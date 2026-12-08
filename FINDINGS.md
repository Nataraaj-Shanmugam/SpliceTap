# SpliceTap — Consolidated Review Findings

**Version reviewed:** 0.0.1 (commit `54c9381`)
**Date:** 2026-08-28
**Scope:** Full codebase, docs and store-readiness, ahead of first Chrome Web Store submission.

## Status — updated 14 October 2026

**Original audit: 53 fixed, 4 declined.** The fourth pass reopened eight
of the 53 (SEC-1, SEC-2, PROD-5, UX-2, UX-3, PERF-10, and A11Y-4 and A11Y-8
in part); all eight are now fixed again, each with a regression test that
fails on the code that had been recorded as fixed. The four declined items
are listed with the trade-off or measurement behind each.

**Second pass: 14 further issues, all fixed** (E2E-7 was reopened by the
fourth pass and is fixed again). A headless suite that loads
the real extension into Chrome found problems no review or unit test had —
including two that made the product unusable. See **Second pass** below.
Three of the 14 were regressions introduced by this project's own remediation
work, which is recorded against each.

**Third pass: 12 further bugs, all fixed.** A feature-by-feature comparison
with Requestly, tested headlessly, found them — including a page running a
stale rule set when rules changed during load (29 of 30 trials), and two
templates that never matched a local API on a port. They are recorded with
the comparison in [PARITY.md](PARITY.md) (P-1 to P-12).

**Fourth pass: 89 findings — 77 fixed, 7 partly fixed with the limit
documented, 5 enhancements not started.** Seven persona reviews
(product owner, QA, end-user developer, compatibility, security,
accessibility, performance), all run headlessly against the real extension,
produced 110 findings — 89 after merging duplicates: 17 High, 39 Medium,
33 Low. Fifteen of the 17 High items were re-run independently before being
recorded. They include two routes by which any web page can read the whole
rule set (so SEC-2 is not fixed), rules matching the URL as the page spelled
it (so the editor's own default pattern misses relative calls), redirect,
precedence and header bugs, a bulk write that silently deletes stored rules,
and a paused tab freezing every rule change. Nine items recorded as fixed
here (the eight above, plus E2E-7 from the second pass) were reopened.
Every High item is now fixed, and the probes that originally reproduced
each one were re-run against the merged code to show it. Evidence, causes,
the per-item fix status and the remaining roadmap are in
[PERSONA-REVIEW.md](PERSONA-REVIEW.md) (PER-1 to PER-89).

**Fifth pass (3 December 2026, commit `f78a8f5`): 35 open defects — 1
Critical, 6 High, 10 Medium, 18 Low — plus 20 product gaps and 6 further
documentation corrections. Verdict: no-go for the Web Store at this commit.**
Four parallel lanes (bugs, product gaps, security and Web Store, release
readiness) audited the batch 2 and 3 work landed since the fourth pass. Any web
page can again read every enabled rule (SWS-1, reopening PER-1/SEC-2 a third
time). Every fetch and XHR can go out with the arguments the page changed
after the call, even with SpliceTap off (BUG-1). The page can read and keylog
the in-page editor (SWS-2). One failed storage read deletes every other rule
and reports success (REL-6). The hosted privacy policy is out of date (SWS-3).
The release gate fails on current Chrome (REL-2). See **Fifth pass** at the end
of this file.

The report after this section is the original audit and is kept as written;
this section records what has changed since.

An earlier revision of this section said "54 of 57 closed" and "still open:
0" while CQ-1 was still open. Both were wrong; CQ-1 had been counted as
closed when only its symptoms were.

Closed in the order the analysis recommended: SEC-1, QA-1, QA-2, A11Y-1 and
A11Y-2 first (silent failure and data loss), then PROD-1, CQ-3/PROD-9,
PROD-2, then the trust and workflow tier (SEC-2, SEC-3, QA-3, CQ-4, PROD-3
through PROD-10, the A11Y set, UX-1/2/3), then the structural cleanup
(CQ-5, CQ-6, CQ-7, CQ-10, CWS-2), the performance items
PERF-2/3/4/5/6/7/9/10, and finally CQ-8.

### CQ-8 — the test gap, closed

The three files carrying the most consequential logic had no coverage at all:
`storage.js` and `background.js` are ESM (which plain CommonJS Jest cannot
`require`), and `injected.js` is an IIFE exporting nothing. That was recorded
as a comment in `tests/utils.test.js` rather than solved.

Three harnesses under `tests/helpers/` close it — an ESM loader that rewrites
only `import`/`export` (so the bytes under test are the bytes Chrome parses,
rather than a Babel transform's output), a `chrome` mock that resolves on
macrotasks so read-modify-write races are actually reachable, and an
interceptor harness with a working `XMLHttpRequest`.

**77 → 226 tests.** Coverage is aimed where regressions are expensive: the
QA-2 mutation chain (these fail against the pre-fix unserialized code, so
they can catch a regression rather than merely describe one), QA-1's save
contract, the S-2 validation boundary including CQ-4, SEC-3's log guard,
SEC-2's nonce channel, and both halves of interception — fetch and XHR.

Two things surfaced while writing them:

- `storage.saveRule` dropped `created` on every update, because it spread the
  incoming rule and an editor rebuilds that from form inputs. Each caller had
  been compensating separately; the invariant now lives once, in the layer
  that knows the previous value.
- Node's `EventTarget` ignores the boolean capture flag on
  `removeEventListener`, which made `injected.js`'s one-shot bootstrap look
  re-keyable. Verified in Chrome 148 that it is not — the harness normalises
  the flag so the tests assert browser behaviour rather than a Node artifact.

### Deliberately not fixed

**PERF-1 — content scripts ship unminified (~86 KB parsed per frame).**
*Sizes as of 10 October:* 92 KB in every frame (the interceptor and the
relay), plus 80 KB in each top frame for the editor host. The top-frame figure
rose from ~55 KB when the overlay began loading the shared rule schema
(src/rule-schema.js, 21 KB), which gives the in-page editor the same
validation as the save boundary instead of an approximation of it — a
deliberate trade, measured, and the reasoning below still applies.
Real, and the largest remaining performance item. Both available fixes cost
more than they save:

- *Minify at package time.* PERMISSIONS.md tells users the packaged build has
  "no bundler, no minifier, no transformation — what you read here is what
  ships", and points them at reading the source to verify the privacy claim.
  Minifying would make that claim false. The market analysis identified
  auditability as this product's only durable advantage over a
  better-resourced competitor; trading it for parse bytes is the wrong way
  round.
- *Inject the overlay on demand* (it is 47 KB of editor loaded on every top
  frame, and most page loads never open it). This needs the `scripting`
  permission, which the extension does not currently request. Adding a
  permission to an extension already asking for `<all_urls>` works directly
  against CWS-1's Extended Review risk, and widens the surface the trust
  pitch rests on.

Revisit if the extension ever gains `scripting` for another reason, or if
real users report page-load impact.

**CQ-9 — the ESLint config is narrow.** Accurate, and a documented trade-off
for a no-build-step extension. `no-unused-vars` structurally cannot see an
unused class method, so no config change would have caught the dead code in
CQ-5. It did catch two real mistakes during remediation (an undefined
`DOMParser`, a duplicate globals key), which is the job it is there for.

**CWS-1 — broad permissions invite Extended Review.** Not a defect. Every
permission is used and justified; the combination is what a network
interception tool requires. Mitigation is preparation, not code.

**PERF-8 — nine closures allocated per `new XMLHttpRequest()`.** Measured
before deciding, in isolated processes to keep GC pressure from one mode out
of the other's numbers: ~315 ns for the pristine bail versus ~342 ns wrapped,
so the wrapping costs about **27 ns per XHR** — 0.03 ms per thousand requests,
against network latency measured in milliseconds. (The absolute figures carry
the test harness's own constructor cost; the delta is the wrapper's own work
and is what matters here.)

The suggested fix is prototype patching plus a `WeakMap`. That would rewrite
the 550-line block carrying Q-1, Q-7, Q-8, Q-12, Q-13, Q-27, QA-6 and QA-7 —
and, more to the point, patching the prototype means *every* XHR gets patched
methods that must each check whether interception applies. That removes
P-1/P-10's pristine bail and adds per-call cost to every request on every
page, including pages with no rules, to save allocation at construction. For
27 ns, it is a net regression in the common case.

The XHR path now has 23 tests, so if this is ever revisited for another
reason, the refactor would be verifiable rather than a leap.

### CQ-1 — closed

The two editors are now one: `src/rule-editor.js`, mounted by
`content/overlay.js` (a ~40-line host, closed shadow root) and by the options
page (a ~120-line host, open shadow root). The order was as planned —
coverage first: 19 end-to-end editor assertions were written and run against
the old overlay before the refactor, then run against both hosts after it.

That coverage also showed the drift had already caused data loss, in both
editors: saving an edit dropped every field the form did not display (an
imported rule's provenance, its notes), and editing a block or delay rule
silently removed its header conditions, widening it to every request on the
URL. Both are fixed, by construction, in the one editor. `options.js` went
from 1,500 lines to ~120.

### Still open (0)

Nothing in the codebase. The four declined items above are decisions, not
backlog.

### Second pass — the headless suite (10 October 2026)

Every finding above came from reading the code, and every fix was checked by
unit tests that run the shipped files under Node. Neither ever loaded the
extension into Chrome. `tests/e2e/` now does: Chrome for Testing, new headless
mode, the real unpacked extension and the packaged Web Store zip, with a
local server reporting what actually reached the network. Its first run found
that the extension could not be installed at all.

| # | Severity | Issue | Origin |
|---|---|---|---|
| E2E-1 | **Critical** | Chrome refused to install the extension: a literal U+FFFF (a Unicode noncharacter) in `src/matcher.js` failed Chrome's stricter UTF-8 check. | Regression from the SEC-1 fix (195c47c) |
| E2E-2 | **Critical** | The popup crashed on every open and never showed the rules: a push onto an undeclared `this.listeners`. | Regression from 659aa10 |
| E2E-3 | **High** | One malformed imported header rule froze the network ruleset: Chrome rejects the whole batch, so a rule switched off kept rewriting traffic while the popup showed it off and said it had worked. | Pre-existing |
| E2E-4 | **High** | Reset reported "All SpliceTap data deleted" but left captured response bodies and the log in session storage, and an armed Capture kept recording afterwards. | Pre-existing |
| E2E-5 | **High** | Editing dropped fields the form did not show, and dropped header conditions from block/delay rules (see CQ-1). | Pre-existing (CQ-1 drift) |
| E2E-6 | Medium | A regex pattern containing `*` was validated as a wildcard, skipping the syntax check and the ReDoS probe; the matcher then silently never ran it. | Pre-existing |
| E2E-7 | Medium | Toasts swallowed clicks on the controls beneath them, indefinitely while hovered — the Import button was unusable right after an export. | Pre-existing |
| E2E-8 | Medium | Popup accessibility (axe): rule rows were buttons containing buttons; two accessible names replaced their visible text; disabled badges and the Reset button failed contrast; every row's actions had identical names. | Partly a regression from A11Y-10; A11Y-2 was incomplete |
| E2E-9 | Medium | Undo reset a restored rule's creation date. | Pre-existing |
| E2E-10 | Low | Mocks were distinguishable from real responses: XHR skipped readyState 2 with status unset until 4, a fetch mock's `url` was empty, and a 404 without a reason phrase reported "OK". | Pre-existing |
| E2E-11 | Low | A cleared interception log refilled with requests still in a tab's 250 ms batch. | Introduced by PERF-4 |
| E2E-12 | Low | The DevTools panel's Clear depended on a native `confirm()`. | Pre-existing |
| E2E-13 | Low | The privacy policy sent users to a reset path that no longer existed, and its storage list omitted the cached theme. | Pre-existing |
| E2E-14 | Low | The editor's close button was announced as "times". | Pre-existing |

Every code fix (E2E-1 to E2E-12, and E2E-14) is covered by a test. Most were
first seen as those tests failing; for E2E-3's stored-rule case and E2E-7 the
failure was shown with a one-off script before the permanent test was
written. E2E-13 is documentation and has no test. Three safeguards came out
of it as well: the packager, `npm run validate` and a unit
test now all refuse a shipped file Chrome would reject (E2E-1);
`declarativeNetRequest` sync isolates a rule Chrome refuses instead of
freezing, and the popup marks that rule "Not applied" (E2E-3); and one shared
rule schema now governs every editor and the save boundary (E2E-3, E2E-6).

The suite also verified, rather than assumed: survival of Chrome's own
service-worker idle shutdown (a message wakes it in ~11 ms with state
intact), interception in same- and cross-origin iframes and on a page whose
CSP forbids all script, broadcast to several open tabs, rapid toggling,
340 rules, rules written by an older schema version, that no surface renders
a hostile rule name or URL as markup, and axe WCAG 2.1/2.2 A+AA audits of
every popup tab, the editor (every rule type) and the DevTools panel, in both
themes.

`npm test` runs the unit suites; `npm run test:e2e` runs the headless suite;
`npm run build` gates on both.

**Dependencies.** `npm audit --omit=dev` reports 0 vulnerabilities: the
extension has no runtime dependencies, and the Web Store zip is built from an
allowlist derived from the manifest, so nothing from `node_modules` can ship.
`npm audit fix` took the dev tooling from 46 advisories to 27. The rest are
deep transitive dependencies of Puppeteer (its FTP/proxy browser-download
path, unused here) and of Jest's coverage instrumentation, and clearing them
needs `npm audit fix --force`, which changes those tools' major versions. For
test-only code that never ships, that breakage risk is not worth taking.

### Not code

Submission is also gated on two things outside the repo: GitHub Pages must be
enabled (`master` / `/docs`) so the privacy-policy URL resolves, and the store
listing needs screenshots at 1280×800 or 640×400.

---

## Method

Seven independent read-only reviewers examined the codebase in parallel, each from a
single perspective: security, Web Store compliance, QA/edge cases, performance,
accessibility & UX, code quality, and product. Each was required to cite `file:line`
and quote real code rather than speculate.

Findings marked **✅ verified** below were then re-confirmed independently, by running
the code rather than re-reading it. That mattered: it turned one theoretical ReDoS
claim into a measured 42-second browser hang, and it protected against the
false-positive classes this codebase has already produced (dynamically-built CSS class
names, methods invoked via `window.*` rather than `this.*`, and stylesheet load races
that mimic missing rules).

**57 findings: 5 Critical, 14 High, 22 Medium, 16 Low.**

---

## Verdict

The engineering here is well above what "v0.0.1" implies. The matcher, DNR sync,
placeholder engine and packaging script are careful and defensively written; 59 tests
pass; the privacy policy's specific claims hold up against the code; and the store
package provably contains only what the manifest references.

**No Web Store blocker was found — the extension is submittable today.**

But it is not yet ready to be a stranger's daily tool. Five Critical issues cause
**silent** data loss or failure — the class of bug where the UI reports success while
the work is discarded — and the single most-used editing surface (the in-page overlay)
is measurably weaker than its duplicate on validation, accessibility and data-loss
protection.

---

## Severity summary

| Area | Critical | High | Medium | Low | Total |
|---|---:|---:|---:|---:|---:|
| Security | 1 | 1 | 1 | 0 | 3 |
| QA / correctness | 2 | 1 | 3 | 1 | 7 |
| Accessibility & UX | 2 | 5 | 5 | 3 | 15 |
| Code quality | 0 | 3 | 4 | 3 | 10 |
| Product | 0 | 3 | 5 | 2 | 10 |
| Performance | 0 | 2 | 4 | 4 | 10 |
| Store compliance | 0 | 0 | 1 | 1 | 2 |
| **Total** | **5** | **14** | **22** | **16** | **57** |

---

## Cross-cutting root causes

Three underlying causes account for 16 of the 57 findings. Fixing these is worth more
than fixing their symptoms individually.

### R1 — Two hand-written rule editors that have already drifted

`options/options.js` (1,516 lines) and `content/overlay.js` (983 lines) each
independently implement schema construction, per-type field handling and validation
for all six rule types. The overlay is the **primary** surface — the popup's New rule
button, the context menu and `Alt+Shift+N` all open it, falling back to options only
on `chrome://` pages — yet it is the weaker of the two.

Confirmed divergences, all in the more-used editor:

| Behaviour | options.js | overlay.js |
|---|---|---|
| URL pattern validated | Yes | **No** — invalid patterns save silently and never fire |
| Name/URL length limits | Yes (100/500) | **No** |
| `statusText` for a mock | Derived from status code | **Hardcoded `'OK'`** — a 404 mock reports "OK" |
| Unsaved-changes guard | Yes (`ruleFormDirty`) | **No** — Escape or a backdrop click discards everything |
| Error announced to screen readers | Yes (`role="status"`) | **No** `role`/`aria-live` at all |
| Rule templates | Six presets | **None** |

**Causes findings:** CQ-1, CQ-2, PROD-3, A11Y-6, A11Y-7.

### R2 — Failures are computed, then discarded

The system detects several failure modes correctly and then throws the result away, so
the user is told everything worked.

- `saveRule`/`setRules`/`toggleRule`/`deleteRule` all ignore the storage layer's
  `{success:false}` return and unconditionally answer `{success:true}` (QA-1).
- `dnrWarning` is produced in exactly two places and **read in zero** (CQ-3 / PROD-9).
- A malformed `queryparams` rule is accepted, breaks the whole DNR batch, and reports
  success (CQ-3).
- Duplicating a headers rule collides its DNR id and silently disables **all**
  DNR-backed rules (PROD-1).

These compound: PROD-1 creates the failure, CQ-3 guarantees nobody sees it.

### R3 — Guards that don't guard, and comments that assert the opposite of the code

Several defences were added, documented, and are wrong:

- The ReDoS guard catches `(a+)+` but not `(a|a)+` — a 42-second hang (SEC-1).
- `.message-container` carries a comment saying it is "fixed-positioned above every
  modal"; it has no `position` and no `z-index`, so every rule-editor validation error
  renders **behind** the modal backdrop (A11Y-1).
- `.rule-checkbox`'s comment claims a "24×24 hit target"; it is 28×18 (A11Y-11).
- The XHR redirect path skips header matching because "G5 enforces this"; nothing
  enforces it, so `fetch` and XHR behave differently for the same rule (CQ-4).
- `popup.js` documents a theme-flash fix and names `options.html` as sharing the bug;
  the fix was never ported there (UX-1).

---

## Critical

### C1 · SEC-1 — ReDoS guard is bypassable; a rule can freeze the tab ✅ verified
**`src/matcher.js:25`, `:53`** · also unguarded at **`content/injected.js:190`**

`NESTED_QUANTIFIER_RE = /\([^()]*[+*][^()]*\)[+*]/` only catches the `(a+)+` shape.
Measured directly:

```
(a+)+$       caught by guard: true
(a|a)+$      caught by guard: false     ← textbook ReDoS shape
(a|b|ab)+$   caught by guard: false
backtracking time for a 28-char URL: 42194 ms
```

This regex runs synchronously on **every request in every frame of every page**
(`<all_urls>`, `all_frames: true`). A single rule pattern like `/(a|a)+$/` — plausibly
arrived at by hand or via an imported rule pack — hangs the tab until force-quit.
`validateUrlPattern` only checks that the pattern *compiles*, so it saves cleanly.

**Fix:** validate by behaviour, not by shape — run the compiled regex against
adversarial probe strings under a few-millisecond budget at save time, and reject on
timeout. Shape blocklists will always be incomplete. Apply the same guard to the
second, currently unguarded `new RegExp()` at `injected.js:190`.

### C2 · QA-1 — Storage failures are reported to the user as success ✅ verified
**`service_worker/background.js:175-179`**, same pattern at `:211`, `:227`, `:237`, `:264`

```js
const savedRule = await this.storage.saveRule(ruleToSave);   // may return {success:false}
this.rules = await this.storage.getRules();
await this.broadcastState();
const dnrResult = await syncDnrRules(this.rules, this.isActive);
return { success: true, rule: savedRule, ... };              // ← always true
```

`storage.saveRule` returns `{success:false, error}` on quota exhaustion. It is never
checked. The reviewer reproduced it: with `chrome.storage.local.set` rejecting on
quota, the handler still answers `success:true`, and `options.js` shows *"Rule saved
successfully!"* and closes the editor. The rule is gone; the user finds out later.

**Fix:** propagate the storage layer's own result in all five handlers.

### C3 · QA-2 — Concurrent saves silently drop one rule ✅ reproduced by reviewer
**`src/storage.js:150-174`** (also `:176-204`)

`saveRule`/`toggleRule`/`deleteRule` are unserialized read-modify-write
(`getRules()` → mutate → `saveRules()`). Two near-simultaneous saves — popup and
options open together, a routine state — lose one:

```
saveRule('b') and saveRule('c') fired concurrently
Final stored rules: [ 'a', 'c' ]      ← 'b' silently gone, both reported success
```

The codebase already solved exactly this for DNR id allocation
(`allocateDnrIdSerialized`, `background.js:44-53`) and never applied the same fix to
the rules array itself.

**Fix:** route all rule mutations through one serialized promise chain.

### C4 · A11Y-1 — Rule-editor validation errors render behind the modal ✅ verified
**`options/options.css:624-629`** vs **`:436-441`**

```css
.modal            { position: fixed; inset: 0; z-index: 1000; background: rgba(4,8,14,.68); }
.message-container{ margin-bottom: 16px; display: flex; flex-direction: column; gap: 8px; }
```

No `position`, no `z-index` — despite `options.js:1289` asserting it is "fixed-positioned
above every modal". Since Save lives outside the `<form>`, submission never happens
natively and the modal stays open, so every validation error ("Name is required",
"Invalid JSON") appears **behind** an opaque, blurred backdrop.

Screen-reader users are unaffected (the live region still fires) — which is precisely
why an AT-only check would miss this.

**Fix:** give `.message-container` `position: fixed` and a `z-index` above 1000, or move
the error surface inside the modal.

### C5 · A11Y-2 — Disabled rules fall below contrast minimums ✅ ratios computed
**`popup/popup.css:920-941`**

`.rule-card.disabled { opacity: 0.62 }` dims the whole row, including the "Disabled"
chip that `popup.js:492` says was added *"instead of relying on dimming"* for exactly
this reason. Composited ratios (WCAG 2.1 SC 1.4.3, needs 4.5:1):

| Element | Theme | Ratio |
|---|---|---|
| `.disabled-chip` text | dark | **2.91:1** |
| rule name / details | dark | **3.27:1** |
| rule name / details | light | **2.54:1** |
| same token, not dimmed | dark | 6.69:1 ✓ |

The correct pattern already exists 500 lines earlier in the same file
(`popup.css:402-413` dims via colour, not opacity, with a comment explaining why).

**Fix:** drop `opacity` on disabled rows; dim via contrast-checked colour tokens.

---

## High

| ID | Finding | Location |
|---|---|---|
| **SEC-2** | Any page — or any third-party iframe — can read the user's entire rule set and forge state via the unauthenticated `__splicetap_sync_state__` CustomEvent. Event name is static, payload validation is shape-only. Enables exfiltration of mock bodies and internal endpoints, and lets a hostile page disable interception for itself while the popup still shows rules as active. | `content/content.js:103`, `content/injected.js:955` |
| **QA-3** | The DevTools interception log has no tab scoping at all — no `tabId` is attached anywhere. Inspecting tab A shows requests intercepted in tab B, breaking the panel's premise and leaking between unrelated sites. | `background.js:272-296`, `devtools/panel.js` |
| **CQ-3 / PROD-9** ✅ | `dnrWarning` is produced in 2 places and consumed in **0**. A DNR sync failure is completely invisible. | `background.js:179,219` |
| **CQ-4** | A `redirect` rule's header/GraphQL match condition is honoured by `fetch` but ignored by XHR, which pre-matches on url+method only — justified by a comment whose premise is false. Same rule, same request, different outcome by API. | `content/injected.js:671-694` vs `:362-389` |
| **PROD-1** ✅ | "Duplicate" copies `dnrRuleId` verbatim; `saveRule` only allocates when absent. Enabling the copy sends two DNR rules with the same id, Chrome rejects the whole batch, and **every** headers/queryparams rule stops working. | `popup/popup.js:796-799` |
| **PROD-2** | Both privacy documents describe importing via a file picker. No `<input type="file">` exists anywhere; import is paste-only. `PRIVACY.md` also directs users to "Options → Rules → Import", which no longer exists. | `docs/privacy.html:420`, `PRIVACY.md:45` |
| **PROD-3** | README sells six rule templates as the fast path to a first mock. They exist only in options.js — and every documented way to create a rule opens the overlay, which has none. | `README.md:239`, `content/overlay.js` |
| **CQ-1** | Two full rule editors, already drifted (see R1). | `options/options.js`, `content/overlay.js` |
| **A11Y-3** | Escape unconditionally calls `window.close()`, discarding a half-pasted import JSON. options.js scopes Escape correctly; the popup does not. | `popup/popup.js:1410` |
| **A11Y-4** | `renderRules()` rebuilds via `innerHTML`; after Delete/Duplicate, focus falls to `<body>`. The DevTools panel already solved this with diff-rendering. | `popup/popup.js:433` |
| **A11Y-5** | `#statusToggle` ships `aria-pressed="true"` and nothing ever updates it — screen readers always announce "pressed", even when the label says "Disabled". WCAG 4.1.2. | `popup/popup.html:42` |
| **A11Y-6** | The overlay's error box has no `role`/`aria-live` and no `aria-invalid` — validation failures are silent for screen-reader users on the most-used editor. | `content/overlay.js:440,660` |
| **A11Y-7** | The overlay closes on Escape/backdrop with no dirty check, discarding in-progress rule JSON. options.js has this guard; the overlay never got it. | `content/overlay.js:600-604,880` |
| **PERF-1** | ~71 KB of unminified, comment-dense content script is parsed in **every frame of every page** at `document_start`. On a 20-50 iframe page that is 1.4–3.5 MB of source lexed per page load, all of it avoidable. No minifier exists in the pipeline. | `manifest.json:18-31` |
| **PERF-2** | While the DevTools panel is open it sends `getRules` every 3s — returning the **full** rules array including every mock body — to compute two integers. | `devtools/panel.js:214-223` |

---

## Medium

| ID | Finding | Location |
|---|---|---|
| SEC-3 | Page can forge interception-log entries and inflate `hitCount`; handler validates only `typeof === 'object'`. Not XSS (panel uses `textContent`), but pollutes the log a developer is trusting. | `background.js:272-294` |
| QA-4 | `{{request.url}}` is substituted into stringified JSON without escaping. A URL containing `"` breaks the JSON, `JSON.parse` throws, and the body silently ships with the literal `{{request.url}}` token. | `src/placeholders.js:71-76` |
| QA-5 | `hitCount` increments live in memory until a 1.5s throttled flush; any rule mutation in that window reloads `this.rules` from disk and discards them permanently. | `background.js:286-292` |
| QA-6 | XHR `abort()` in patch mode doesn't cancel the real in-flight request — a POST with side effects completes against the live backend after the page cancelled it. | `content/injected.js:868-913` |
| CQ-2 | `statusText` hardcoded `'OK'` in the overlay; a 404 mock reports "OK". | `content/overlay.js:770-776` |
| CQ-5 | ~1/3 of `storage.js` and ~1/2 of `utils.js`'s public surface is dead — backup/restore, quota, templates, `importRulesFromFile` — but reads as live product functionality. | `src/storage.js:299-474`, `src/utils.js` |
| CQ-6 | `escapeHtml` in 3 copies with **different** behaviour (`panel.js` also escapes `/`); `generateId` in 4 copies with 2 different id formats (`rule_` vs `item-`). | multiple |
| CQ-8 | Zero tests for `storage.js`, `background.js` message handlers, or `injected.js` — the three highest-risk files. Both CQ-3 and CQ-4 would have been caught by a `validateRule` unit test. | `tests/` |
| A11Y-8 | `role="tablist"` with no arrow-key navigation; the ARIA APG requires it. | `popup/popup.js:234-237` |
| A11Y-9 | Disclosure panels never return focus to their trigger on close. | `popup/popup.js:1244-1256` |
| A11Y-10 | Rule card is `role="listitem"` but interactive and `tabindex="0"` — AT users may not learn it's activatable. | `popup/popup.js:498` |
| UX-1 | `options.html` hardcodes `theme-dark` and applies the real theme only after an async round-trip — light-theme users get a dark flash on every open. The popup's fix was never ported. | `options/options.html:11` |
| PERF-3 | Search does a full `innerHTML` rebuild plus a `JSON.stringify` per rule on **every keystroke**, with no debounce, and re-attaches ~5 listeners per rule. | `popup/popup.js:282,930-951` |
| PERF-4 | One `sendMessage` per intercepted request, unbatched — a busy mocked page can pin the service worker awake continuously. | `content/content.js:161-176` |
| PERF-5 | O(rules) `Array.find` per intercepted request just to bump `hitCount`. | `background.js:287` |
| PERF-6 | `broadcastState()` queries **all** tabs (including `chrome://`) and sends the full rules array to each, on every rule edit. | `background.js:514-531` |
| PROD-4 | No rule reordering, though precedence is explicitly first-match-in-array-order. Only recourse is delete-and-recreate or hand-editing exported JSON. | `src/matcher.js:153-175` |
| PROD-5 | Chaos mode fails a percentage of **every request on every site**, unscoped, and is absent from README and the landing page entirely. | `content/injected.js:70` |
| PROD-6 | No passive indicator that SpliceTap is active — the icon never changes and no badge shows rule counts. For a tool that silently rewrites traffic, this is a trust gap. | `background.js:635` |
| PROD-7 | `hitCount` is tracked and persisted but rendered nowhere; per-rule confirmation requires discovering a custom DevTools panel. | `popup/popup.js` |
| PROD-8 | No bulk actions, grouping, or per-site scoping; master toggle is all-or-nothing. | popup/options |
| CWS-1 | `<all_urls>` + `declarativeNetRequestWithHostAccess` + MAIN-world injection is the documented trigger profile for Extended Review. Not a rejection cause — every permission is used and justified — but expect a longer review. | `manifest.json:7-40` |

---

## Low

| ID | Finding | Location |
|---|---|---|
| QA-7 | Mocked XHR `responseType: 'document'` returns a string, not a `Document`. | `content/injected.js:516-543` |
| CQ-7 | One stale `TODO.md` citation survived the doc cleanup. | `tests/dnr.test.js:8` |
| CQ-9 | ESLint runs 7 rules and structurally cannot catch any bug class in this review; "0 lint errors" is not a quality signal here. | `eslint.config.js:56-67` |
| CQ-10 | Two files over 1,500 lines; one 377-line function; the 30000ms delay cap is duplicated in three files, named in only one. | `options/options.js:340-717` |
| A11Y-11 | `.rule-checkbox` is 28×18px, below the WCAG 2.2 SC 2.5.8 24×24 minimum — and its own comment claims 24×24. | `popup/popup.css:974-984` |
| A11Y-12 | `<main>` carries `role="list"`, overriding the landmark; the popup has no `main` landmark. | `popup/popup.html:90` |
| UX-2 | Undo toast sits after the footer in DOM order and only pauses its timer on hover, not focus — keyboard users can't reach Undo in time. | `popup/popup.js:1540` |
| UX-3 | Required fields have no visual indicator; the only signal is a post-save error. | `options/options.html:114` |
| PERF-7 | Rule matching is a full linear scan per request with no host-prefix fast path (fine below ~50 rules). | `src/matcher.js:153-175` |
| PERF-8 | Six closures allocated per `new XMLHttpRequest()` once any rule exists, instead of prototype patching + `WeakMap`. | `content/injected.js:462-936` |
| PERF-9 | Every rule save does a full `getBytesInUse()` scan plus a separate stats get+set — 4 storage round trips per single-field change. | `src/storage.js:75-100` |
| PERF-10 | DNR diff does a `JSON.stringify` pair per rule, and `syncDnrRules` runs on every save even when no DNR-backed rule changed. | `service_worker/dnr.js:248-257` |
| PROD-10 | README says the DevTools panel polls every 2s; it is 3s. | `README.md:187` |
| CWS-2 | ~24 lines of commented-out dead JS ship inside `devtools/devtools.html`. | `devtools/devtools.html:10-34` |

---

## Recommended order

**Before submission** — silent failure and data loss, all small and contained:

1. **C1 / SEC-1** — ReDoS. A user can freeze their own browser with a legal rule.
2. **C2 / QA-1** — stop reporting storage failures as success.
3. **C3 / QA-2** — serialize rule mutations.
4. **PROD-1** — reset `dnrRuleId` on duplicate (one line).
5. **CQ-3 / PROD-9** — surface `dnrWarning` (makes #4's failure mode visible).
6. **C4 / A11Y-1** — `position: fixed` + `z-index` so validation errors are visible.
7. **C5 / A11Y-2** — remove `opacity` dimming on disabled rules.
8. **PROD-2** — correct the privacy documents; they currently describe a feature that
   does not exist, in the document reviewers read most closely.

**Shortly after** — trust and daily usability: SEC-2 (token the sync channel), QA-3
(scope the log by tab), A11Y-3/4/5, PROD-3 (templates in the overlay), PROD-6 (active
indicator).

**Then** — the structural fix: **R1**, collapsing the two rule editors into one. That
single refactor closes CQ-1, CQ-2, PROD-3, A11Y-6 and A11Y-7, and stops the drift from
recurring. Roughly 1,500 lines removed.

**Opportunistic:** PERF-1 (add minification — zero risk, largest per-page win),
PERF-2/3, and the Low table.

---

## What is already sound

Worth recording, so it isn't re-litigated:

- **No Web Store blocker.** Every declared permission is used; every privileged API has
  its permission. No `eval`, no `new Function`, no remote code, no inline scripts or
  handlers anywhere in the four extension pages.
- **Privacy claims hold.** The 200-entry cap, session-only log, "bodies never stored"
  and query-param redaction were each checked against the code and match. No telemetry
  exists — verified by repo-wide search.
- **Packaging is provably clean.** All 26 zip entries are byte-identical to source; no
  tests, docs, `node_modules` or `.git` leak in.
- **No exploitable XSS and no exploitable prototype pollution**, both checked
  empirically rather than by inspection — every `innerHTML` sink traced, and the
  merge-patch clone semantics tested in both directions.
- **The DNR header denylist is correct**, blocking CSP/HSTS/X-Frame-Options/Set-Cookie
  at both save time and build time.
- **The hot path is already well optimised** — compiled-pattern caching, zero-rule
  bail-outs, throttled persistence, DNR no-op skip, visibility-gated polling with
  diff-rendering.
- **59/59 tests pass; ESLint reports 0 errors and 0 warnings.**

---

## Fifth pass — production readiness (3 December 2026)

**Commit:** `f78a8f5` (branch `V0.0.1`, 159 commits ahead of `master`).
**Method:** four lanes ran in parallel, each told to report only new problems
or reopened ones (`REOPENED <id>`), each with a reproduction:

- **Bugs and correctness:** interceptor, matcher, network rules (DNR), storage, importers, editor.
- **Product gaps:** benchmarked against Requestly, ModHeader, Charles, Mockoon, MSW, Mokku and Chrome DevTools overrides; the UI driven headlessly.
- **Security and Web Store:** hostile page, hostile import file, XSS, data handling, packaging, store policy.
- **Release readiness:** build, CI, versioning, performance, migration, test health, store assets.

**Browsers:**
- The baseline ran on **Chrome for Testing 158**, because this environment sets `PUPPETEER_EXECUTABLE_PATH=/usr/bin/google-chrome`.
- The release lane also ran Puppeteer's pinned **148** and the manifest's minimum, **120**.

**Re-checked by the coordinator:**
- Re-run independently: SWS-1 (5/5 runs leaked the secret rule), BUG-1 (both probes) and REL-6.
- Line references spot-checked against HEAD for SWS-3, SWS-4, SWS-5, REL-10, REL-14, GAP-2 and GAP-5.

**Baseline at `f78a8f5`:**

| Check | Result |
|---|---|
| Unit tests | 2107 / 2107 pass |
| ESLint | clean |
| Manifest validator | passes |
| Headless e2e | 776 pass · 2 fail · 1 skip of 779, 588.7 s, Chrome for Testing 158 |

The two e2e failures are test defects (REL-2).

Each lane's probe scripts lived in the session's scratch space, which does not persist. Every entry below therefore states its reproduction in words.

### Verdict

**No-go for the Chrome Web Store at `f78a8f5`.** The package is sound:
- the ZIP is 37 files, byte-identical to source;
- it installs from the ZIP and works on Chrome 120 and 158;
- axe is clean in both themes;
- data from `master` upgrades cleanly.

What blocks submission is a page-readable rule set, a request-integrity bug that affects every page even with the extension off, a privacy policy that omits features, a remote-code review risk, a red release gate on current Chrome, and missing store graphics.

### Severity summary

| Severity | Count | IDs |
|---|---|---|
| Critical | 1 | SWS-1 |
| High | 6 | BUG-1, SWS-2, SWS-3, SWS-4, REL-2, REL-6 |
| Medium | 10 | BUG-2–6, SWS-5, REL-3, REL-4, REL-7, REL-8 |
| Low | 18 | BUG-7–12, SWS-6, SWS-7, REL-9–18 |

**Merged duplicates:**
- BUG-13 and BUG-14 are REL-2.
- REL-1 and DOC-8 are SWS-3.
- REL-5 is SWS-4.
- DOC-1 is REL-15; DOC-2 is REL-11.
- GAP-8's error-message part is REL-14.

**Severity changed by the coordinator:** REL-6 was reported as Medium and is recorded as High. It is total, silent data loss — the read-side twin of QA-1, which was Critical.

**Reopened or partly undone:**
- **PER-1 / SEC-2:** the page can read the rule set again (SWS-1).
- **PER-7:** only the wrappers' `name` and `length` were fixed (SWS-6).
- **PER-55:** "log near-misses in debug mode" was never built (GAP-2).
- **PER-62:** duplicate detection misses converted mock rules (GAP-6).

**Earlier statements in this file that are no longer true:**
- "No `eval`, no `new Function`" under *What is already sound* — code responses compile with the AsyncFunction constructor (SWS-4).
- "27 remain, all need `--force`" under *Dependencies* — 33 advisories exist, all dev-only. A plain `npm audit fix` clears cross-spawn (critical), ws (high) and the glob/minimatch chain; the rest need Puppeteer 26.

### Critical

#### SWS-1 · Any web page can read every enabled rule for every site — REOPENED PER-1 / SEC-2
- **Evidence:** verified. Proof of concept 5/5, re-run 5/5 on a byte-identical copy of HEAD.
- **Preconditions:** the extension is on; at least one enabled mock, block, delay, redirect or request-body rule exists for any site; the user visits the attacker's page. No interaction is needed.
- **Mechanism:**
  - The page creates a same-origin iframe whose server sends its headers at once and its body later.
  - The parent polls `iframe.contentDocument` in a MessageChannel loop. When the new Document commits, before it has a document element and so before any `document_start` script runs, the parent adds a capture listener for `__splicetap_bootstrap__`.
  - When the body arrives, `content/injected.js:3943` registers its listener and `:3948` fires `__splicetap_ready__`. The relay's `dispatchBootstrap()` (`content/content.js:60-65`, called at `:83`) then dispatches the nonce in a DOM CustomEvent.
  - The parent's earlier listener reads the nonce and subscribes to `__splicetap_sync_state__:<nonce>`.
  - `forwardStateToInjected` (`content.js:203-226`) then hands over `_interceptorRules()` (`service_worker/background.js:508-518`, `:1614-1617`): every enabled interceptor rule for every site, including mock bodies, tokens in them, redirect targets, code-response source and settings.
  - With the nonce, the page can also forge capture events (`content.js:322-338`), log events (`:340-348`) and deactivation.
- **Fix:** stop passing the nonce or state through DOM events a page can listen for. For example, transfer a `MessagePort` at `document_start` in a way the page cannot pre-subscribe to. Also scope the rules sent to each frame to those whose URL and page conditions can match that frame's origin, so a leaked channel exposes little.

### High

#### BUG-1 · Requests go out with the arguments as they are after an internal await, not as they were at call time — even with no rules or SpliceTap off
- **Evidence:** verified, and re-run.
- **Where:**
  - `content/injected.js:1718-1737`: `heldFetch` calls `originalFetch(args)` after `await holdForState()`.
  - `:1780-1783`: `await readBodyText(...)` whenever any rule has a GraphQL or payload condition.
  - `:3069-3090` and `:3107`: `holdSend` replays `send(args)` later.
  - `:1862-1866`: delay rules.
- **What happens:**
  - A page that changes a shared init, headers object or body right after calling `fetch` sends the later values.
  - This happens before the first state arrives on every page, with zero rules and with the extension off. After that, it happens on every fetch while any GraphQL or payload rule is enabled, even one that matches nothing.
  - A held XHR sends a `FormData` changed after `send()`. It also accepts `setRequestHeader` after `send()`; natively that throws `InvalidStateError`.
- **Reproduction:**
  - Native Chrome: `/api/m1` receives `X-N: 1`, body `"one"`.
  - With SpliceTap on and no rules, and again with it off: `X-N: 2`, body `"two"`.
  - Two sequential bodies with a plain mock enabled arrive as `["one","two"]`. Add a GraphQL rule for another URL and they arrive as `["two","two"]`.
- **Fix:** take a synchronous snapshot on entry (`new Request(resource, init)`, or copy the init and `new Headers`). Clone the XHR body in `send()`. Reject `setRequestHeader` while the request is held.

#### SWS-2 · The page hosting the in-page editor can read it and log keystrokes
- **Evidence:** verified.
- **Where:**
  - The shadow root is created at `src/rule-editor.js:1545` and mounted at `:1555`; `content/overlay.js:125-126` asks for closed mode.
  - A document-level capture `keydown` listener sits at `:1631`. Only Escape is stopped (`:1715-1716`).
  - The `input` and `change` listeners at `:1625-1626` never stop propagation.
- **What happens:**
  - `window.find()` matches the rule name, body and captured response inside the closed shadow root.
  - Composed key and input events reach the page's listeners.
  - **Edit** opens any site's rule on the active tab (`popup/popup.js:1862-1867`, `:1898-1916`), as does the capture hand-off (`:2803-2808`). So any page can see another site's mock body as the user edits it.
- **Fix:** edit rules for other origins only on extension pages. Alternatively, host the overlay in an iframe on the extension's own origin.

#### SWS-3 · The hosted privacy policy is stale, and deleted rules' secrets stay in history
- **Evidence:** verified. Also reported as REL-1 and DOC-8.
- **Where:** `docs/privacy.html:336` (last updated 10 October 2026). GitHub Pages serves it from `master`, and it is the page the store listing links to.
- **What happens:**
  - The page never mentions:
    - the optional `webRequest` permission;
    - code responses;
    - editor drafts;
    - HAR export with unredacted bodies;
    - request-body rules.
  - Neither it nor `PRIVACY.md` mentions edit history (`spliceTapRuleHistory`, about 500 KB of past versions including bodies and code) or groups.
  - A deleted rule's old versions, secret values included, remain in `chrome.storage.local`. They are kept for 24 hours.
- **Fix:**
  - Regenerate `privacy.html` from `PRIVACY.md` and disclose history, groups and their retention.
  - Purge a rule's history when the rule is deleted, or add "Clear history".
  - Make sure `master` carries the new page when submitting.

#### SWS-4 · Code responses compile stored strings into functions in the page — a remote-code review risk
- **Evidence:** code-read. The policy point is from memory, because developer.chrome.com could not be reached from the audit environment. Also reported as REL-5.
- **Where:** `content/injected.js:1570-1586`. `reflectConstruct(AsyncFunction, ['request', '"use strict";' + code])` is at `:1579`.
- **What happens:**
  - The feature is opt-in and user-written, but reviewers scan for string-to-code evaluation, and `chrome.userScripts` is Chrome's sanctioned route for this.
  - This file's own "No `new Function`" claim is false, which undercuts the reviewer justification.
  - Together with CWS-1, it makes Extended Review or a rejection more likely.
- **Fix:** ship the first store build without code responses, or move them to `chrome.userScripts`. If they ship as they are, include a reviewer note: off by default, user-written, never fetched.

#### REL-2 · The release gate fails on current Chrome
- **Evidence:** verified. Also reported as BUG-13 and BUG-14.
- **Where:** `tests/e2e/b3-ui.e2e.test.js:398-410` and `:897-910`; `package.json:7`.
- **What happens:** both tests fail 3/3 on Chrome for Testing 158 and pass 54/54 on 148, so `npm run build` exits 1 on current Chrome. The product is correct in both cases.
  - **Escape test (`:406`):** clicking a `<select>`'s `<label for>` opens its native picker. The first Escape closes the picker without reaching the page; the second closes the panel. `popup/popup.js:871-877` is right.
  - **Forced colours (`:907`):** CDP's emulated `forced-colors` turns the media query on but doesn't force the palette, so `CanvasText` resolves to `rgb(0,0,0)` while the body keeps `rgb(16,24,40)`. `popup/popup.css:2265-2283` is right.
  - Nothing pins the browser under test.
- **Fix:**
  - Focus the select from the keyboard, or press Escape twice.
  - Compare colours with a probe element styled `CanvasText`, or assert only a visible border, as `b2-ui.e2e.test.js:489-495` does.
  - Pin the e2e browser, and run 120 plus current stable in CI.

#### REL-6 · One failed storage read during a save silently deletes every other rule
- **Evidence:** verified with the repo's Chrome mock, and re-run.
- **Where:**
  - `src/storage.js:177-184`: `getRules()` returns `[]` on any error.
  - `:623-626`: `saveRule` reads, modifies and writes.
  - `:119-121`: `loadAll` falls back to defaults.
- **What happens:**
  - One `storage.local.get` failure (an IO error, a damaged profile, a shutdown race) makes `saveRule` write `[newRule]` and return `success: true`. Stored `[a, b]` became `[c]`.
  - `loadAll` similarly boots with zero rules, and the next sync removes every network rule.
- **Fix:** a failed read must fail the change. Fall back to `[]` only where rules are being displayed.

### Medium

| ID | Finding | Where | Fix |
|---|---|---|---|
| BUG-2 | The in-page editor's **Versions** is shown but always fails with "not available to web pages", so Restore can't be reached. The e2e suite stubs both messages, so it never sees the refusal. | `src/rule-editor.js:2381-2384`, `:2413-2476`; `background.js:58-61`; `tests/e2e/b3-editor.e2e.test.js:14-35` | Hide Versions in the overlay, or allow both messages from the top frame with sender checks; remove the stub. |
| BUG-3 | `fetch(Request, init)` through a mocked 3xx drops the init's headers, body and signal. A POST is followed with an empty body, and it resolved after 1505 ms instead of aborting at 150 ms. A string URL works. | `content/injected.js:1344` | `copyRequestInit(await requestInit(resource), config \|\| {})`, then apply the 303 and POST→GET rules. |
| BUG-4 | Merge import joins an incoming group that is switched off into a same-named group that is on, so its rules go live silently. This applies to a Requestly Inactive group and to a SpliceTap v2 group that is off. | `popup/popup-helpers.js:257-279`; `popup/popup.js:3414-3426` | Join only when both are on or both are off; otherwise create a separate group or import the rules switched off, and say so in the report. |
| BUG-5 | Charles Map Remote import drops the query string when "Map To" has a path: `/api/old?id=5&page=2` → `/echo` with no query. A blank destination port becomes the scheme's default port (port behaviour found by code reading). | `src/importers/charles.js:425-442` | Carry the source's query and port over, or warn and skip. |
| BUG-6 | The abort reason is lost. `AbortSignal.timeout` gives AbortError instead of TimeoutError, and `abort(reason)` loses the reason. This also happens on unmatched fetches once any rule exists. | `content/injected.js:763-771`, used at `:1757-1760` and elsewhere | Reject with `signal.reason`; let `originalFetch` reject unmatched requests. |
| SWS-5 | The content-script allowlist is too broad. Code in the top frame's isolated world (that is, a compromised renderer) can read **all** rules including disabled ones, overwrite any rule by id, and create an enabled redirect such as `*://bank.example/*` → `https://attacker.example/`. One compromised site becomes persistent control of traffic to every site. | `background.js:58-64`, `:491-518` | Content-script `getRules` always scoped to interceptor rules; accept `saveRule` and drafts only within a single-use editor session that the popup grants for that tab and rule. |
| REL-3 | There is no CI, no tags or releases, no CHANGELOG and no branch protection. `build.sh` never runs e2e, and `npm run build` packages before e2e runs. `CONTRIBUTING.md:101` cites a CHANGELOG that doesn't exist. | repo root; `build.sh:46-66`; `package.json:7` | Add a GitHub Actions workflow: `npm ci` → validate → lint → jest → package → e2e on a pinned browser, matrix 120 + stable. Upload the ZIP and its sha256; tag releases; protect `master`. |
| REL-4 | `master` and this branch both build `splicetap-v0.0.1.zip`. The checkout's untracked `dist/` holds a 29-file **master** build, while HEAD builds 37 files. Nothing ties a build to its commit. | `manifest.json:4`; `scripts/package-extension.js:310` | Ship as 0.1.0 and bump on every upload; put the short SHA in `version_name` and the ZIP name; clear `dist/` when packaging. |
| REL-7 | Every frame now parses 281 KB of content script (96 KB when PERF-1 was declined), plus 231 KB of editor per top-level page. On a 20-iframe page with 0 rules, load is about 24% slower (144→181 ms median), script time goes from 1.2 to 25 ms and heap from 7.5 to 12.4 MB. Every frame holds every enabled rule's body. | `manifest.json:19-38` | Revisit PERF-1: concatenate the 4 MAIN-world files, lazy-load the editor, and scope rules to each frame (see SWS-1). |
| REL-8 | There is no in-product way to report a bug: no version shown, no "copy diagnostics", no "Report a bug". The product has no telemetry by design, so user reports are the only failure signal. | `popup/popup.html:358-370` | Add a Settings row: version and SHA, "Copy diagnostics" (redacted) and a prefilled `issues/new` link. |

### Low

| ID | Finding | Where |
|---|---|---|
| BUG-7 | Try a URL and the "Shadowed by" chip use list order, but Chrome gives an all-request block or redirect priority `100000 - index` and query-param rules priority 1. The tool names the wrong winner. | `background.js:1452-1470`; `dnr.js:395`, `:406` |
| BUG-8 | A Charles location with port 443 or 80 and no protocol needs a literal `:443` in the URL, which browsers drop, so the rule never matches. | `src/importers/charles.js:166-180` |
| BUG-9 | The ModHeader importer warns that "only the first matching rule" applies, but Chrome applies both headers rules. | `src/importers/modheader.js:386-393` |
| BUG-10 | Versions lists "Differs: on/off state, group", but Restore keeps both as they are. | `src/rule-editor.js:218-219`, `:252-257`; `background.js:1145-1150` |
| BUG-11 | A version's "saved at" time is the last on/off switch or group move, because `lastModified` serves both purposes. | `src/storage.js:535-537`, `:305`, `:692` |
| BUG-12 | Aborting an XHR that is still held fires `loadend` without `loadstart`. | `content/injected.js:3001-3011`, `:3107-3109` |
| SWS-6 | Every page can detect SpliceTap: the `__SPLICETAP_INITIALIZED__` window flag, the wrappers' non-native `toString`, and `x-splicetap-rule` headers that expose rule names. This also makes SWS-1 targetable. REOPENED PER-7 in part. | `content/injected.js:200-207`, `:1717`, `:2025`, `:3406`, `:1688-1689` |
| SWS-7 | `/\/users\/\d+\/(x\|x)+$/` passes the ReDoS probe and takes 125 ms at 24 characters, growing about ×4 for every 2 more. With the optional network observer on, the service worker runs it on URLs the page chooses. Residual of PER-3. | `src/matcher.js`; `background.js:2070-2076` |
| REL-9 | No stored schema version exists, and the `update` handler only logs. Rolling back to `master` re-enables rules in groups that are switched off. | `background.js:1790-1793` |
| REL-10 | `build.sh` is committed as mode 100644, so the README's `./build.sh` fails with "Permission denied". | `git update-index --chmod=+x build.sh` |
| REL-11 | `engines.node >=16` is wrong: eslint 10 needs Node 20.19 or later. browserslist claims Firefox 109+, but Firefox can't load this manifest (service-worker background, `world`, `match_origin_as_fallback`). Also reported as DOC-2. | `package.json:44`, `:46-50` |
| REL-12 | CONTRIBUTING has the wrong clone URL, cites a missing `tests/test-extension.js`, a missing CHANGELOG, disabled Discussions and options-page "credits" that don't exist, and lacks `npm ci`, lint and e2e steps. | `CONTRIBUTING.md:15`, `:54`, `:101`, `:235`, `:246` |
| REL-13 | Every `<iframe sandbox>` without `allow-scripts` logs 4 "Blocked script execution" errors from the extension, one per MAIN-world file. | `manifest.json:19-38` |
| REL-14 | The friendly quota message matches `QUOTA_BYTES`. Chrome 158 says `Resource::kQuotaBytes quota exceeded`, so users see the raw string. | `src/storage.js:169`; match `/quota/i` |
| REL-15 | The store description says "Six rule types"; there are seven. Also reported as DOC-1. | `manifest.json:5`, `package.json:4`, `docs/index.html:14`, `:1104` |
| REL-16 | The ZIP is not reproducible: DOS timestamps come from `new Date()` and the local timezone, and two builds differ by 74 bytes. Entries are stored uncompressed: 1.25 MB vs 360 KB deflated. | `scripts/package-extension.js:70-73`, `:88` |
| REL-17 | No screenshot (at least one is required) or 440×280 tile is in the repo. The 128 px icon fills its canvas with no 16 px safe-area padding. | `assets/icons/icon-128.png` |
| REL-18 | Repository hygiene: a `.gitignore` copied from another project, `.impeccable/` committed, audit documents in the root, test files named after work batches, unconditional `console.log` lines (`background.js:161`, `:1791`; `popup.js:100`; `devtools.js:54`, `:66`, `:76`), and 14 `wip:` and 25 merge commits waiting to land on `master`. | — |

### Product gaps

Ranked by impact. Effort: S = small, M = medium, L = large. "Build now" means before or with the first store release.

| ID | Gap | Impact | Effort | Recommendation |
|---|---|---|---|---|
| GAP-1 | The DevTools panel lists only requests a rule handled (`devtools/devtools.js:5-10`). Capture must be armed beforehand in the popup, keeps at most 25 entries and has no search. Mokku and DevTools overrides mock real traffic in one click. | High | M | v0.1: an "All requests" view built on `onRequestFinished` and `getContent()`, with Mock, Patch, Block and Delay on each row. No new permission. |
| GAP-2 | A rule that doesn't match is invisible. A wrong method, a site mismatch, or `/api/user` against `*/api/users*` produce no row; the popup only says "No hits yet". Try a URL resolves relative URLs against `https://example.test` (`background.js:76`). CHANGED PER-55. | High | M | Build now: list near-misses with the condition that failed (`explainRuleMatch` exists); resolve against the page's origin. |
| GAP-3 | No installable build: 0 GitHub releases, no store listing. The README badge and the website footer link to an empty Releases page. | High | S | Build now: attach the ZIP to a GitHub release, then submit to Chrome and Edge. |
| GAP-4 | A new mock rule shows 28 controls, and the response body starts at y=1235 in an 800 px viewport. | High | S | Build now: collapse optional conditions under "More conditions (n set)". |
| GAP-5 | The badge shows the global count of enabled rules (`background.js:411`, no `tabId`); nothing says "this page is mocked". Extends PER-58. | High | S | Build now: show each tab's own intercept count; optionally an in-page pill. |
| GAP-6 | Team rule packs can't be updated. Importing v2 adds a second copy and the stale one keeps winning. Re-importing a Requestly export duplicates every mock, because storage adds `statusText: "OK"` (`storage.js:336-337`), so the duplicate check (`popup.js:3021-3034`) never matches. Export is all-or-nothing. CHANGED PER-62. | Medium | M | Build now: normalise rules before comparing. v0.1: stable ids, update in place, per-group export. |
| GAP-7 | An invalid JSON mock body (`{"a": 1,,}`) is saved silently and served as `application/json` (`rule-editor.js:420-430`). There is no Format button. | Medium | S | Build now: inline warning before saving, plus Format. |
| GAP-8 | Real-size fixtures hit the 10 MB `storage.local` ceiling: the fourth 3.2 MB mock fails. There is no usage meter in the editor and no `unlimitedStorage`. The error text is REL-14. | Medium | S | Build now: "x of 10 MB" display; consider `unlimitedStorage`. |
| GAP-9 | Import is paste-only, in the popup. There is no file picker or drop zone. | Medium | S | Build now: Import from file with drag and drop on the options page. |
| GAP-10 | Importers are hidden: the empty state offers only Create and Record (`popup.js:1700-1713`), and the website never mentions importing, groups, history or Try a URL. | Medium | S | Build now: "Import from Requestly, ModHeader…" in the empty state; a "Switching?" section on the website. |
| GAP-11 | The rule list stays 380 px wide even when opened in a tab: about 6 rows visible, no filters by type, on/off or hits, and reordering only up, down or to the top. Speed at 600 rules is fine. | Medium | M | v0.1: responsive list beside the editor, filter chips, drag to reorder. |
| GAP-12 | Rules can't be limited to a single tab. ModHeader filters by tab, tab group or window. | Medium | M | v0.1: DNR session rules' `tabIds`, and tell the interceptor its tab. |
| GAP-13 | Rules can't be preloaded into Playwright or Cypress browsers. | Medium | M | Defer: a managed-storage policy, or a bundled `rules.json` read at startup. |
| GAP-14 | The panel exports HAR, but a HAR can't be imported as mocks. | Low | M | v0.1. |
| GAP-15 | There is no switching between scenarios: groups can't be made mutually exclusive, and there's no group shortcut. | Low | S | v0.1. |
| GAP-16 | The 14 placeholders don't appear anywhere in the mock-body editor (`rule-editor.js:1235`). | Low | S | Build now: a hint and an "Insert placeholder" menu. |
| GAP-17 | There is no help link and no shortcut list anywhere in the UI. | Low | S | Build now. |
| GAP-18 | The Requestly importer silently broadens two rules, breaking its own "never silently change what a rule does" (`requestly.js:15-18`): "Contains `localhost:3000`" becomes `pageDomains ["localhost"]`, every port (`requestly.js:383-389`), and `serveWithoutRequest: false` now skips the network. | Low | S | Build now: add two warnings. |
| GAP-19 | A mostly successful import looks like a failure: a red toast over a red report, and "Convert 8" vs "7 of 9". | Low | S | Build now. |
| GAP-20 | No mocks from OpenAPI, and no generated data sets. | Low | L | Won't for v0.x; point users to Mockoon or Prism with a redirect. |

### Documentation claims that are false or overstated

| ID | Claim | Reality |
|---|---|---|
| DOC-3 | The website (`docs/index.html`) says "6 Rule Types" (`:1105`), "Six Ways" (`:1328`) and "8.5K Lines" (`:1113`), labels block and redirect "in-page only" (`:1339-1363`), and promises "about thirty seconds" (`:1290`, `:1527`). | 7 types and about 23K lines of shipped JS. Block and redirect reach every resource through the network layer. Install needs a clone. Importers, groups and history are never mentioned. |
| DOC-4 | README:481 and `docs/index.html:1605` link to Discussions; README:11 and `:1593` link to Releases. | Discussions are disabled; there are 0 releases. |
| DOC-5 | README:148 says block and redirect don't reach scripts, styles, images or navigations; README:306 omits request-body rules and EventSource. | With "all requests" on (the default), they reach all of these; the README's own reach table says so. |
| DOC-6 | The README data model: six types (`:380`), `notifications` and `autoBackup` settings (`:404`), and a stale structure tree. | `requestBody` is missing; both settings were removed (`storage.js:49`); the tree omits `src/importers/`, `src/redact.js` and `devtools/har.js`. |
| DOC-7 | PARITY.md:36-40 says there is no importer for ModHeader, Charles or Resource Override; `:94` says eight templates. | All four importers exist; there are 11 templates. |
| DOC-9 | README:235 says import "skips exact duplicates". | Only for SpliceTap exports, not converted mocks (GAP-6). |

### Chrome Web Store go/no-go

| Item | Status | Note |
|---|---|---|
| Manifest valid; validator passes | ✅ | |
| Description ≤ 132 characters | ✅ | 130; says "Six" (REL-15) |
| ZIP contains only what the manifest needs | ✅ | 37 files, byte-identical to source, no `node_modules` |
| Installs and works on Chrome 158 and on the minimum, 120 | ✅ | Chrome 120 checked by one manual smoke test only |
| User data handled securely | ❌ | SWS-1, SWS-2 |
| Privacy policy accurate | ❌ | SWS-3 |
| No remote or evaluated code | ⚠️ | SWS-4: decide before submitting |
| Permissions minimal and justified | ✅ | PERMISSIONS.md; `webRequest` is optional and released |
| Broad host access / MAIN world / all frames | ⚠️ | Expect Extended Review (CWS-1) |
| Version identifies the build | ⚠️ | REL-4 |
| At least one screenshot; promo tile | ❌ | REL-17 |
| Tests pass on current Chrome | ❌ | REL-2 |
| CI; tagged, reproducible artifact | ❌ | REL-3, REL-16 |
| Accessibility | ✅ | axe clean on 12 surfaces, light and dark |
| Updating from `master` data | ✅ | 6/6 rules, settings and network rules kept, 0 errors |

### Measurements

| Metric | Value |
|---|---|
| Unit suite | 2107/2107, 9.5–12.3 s; no open-handle warning in 5 runs |
| e2e suite | 588.7 s; reliability and interception 3/3 runs green |
| Content script per frame / extra per top frame | 281 KB / 231 KB (`master`: 96 / 81 KB) |
| 20 iframes, 0 rules, vs no extension | load 181 vs 146 ms; script 25 vs 1.2 ms; heap 12.4 vs 7.5 MB |
| Service-worker heap | 0.61 MB idle; 1.19 MB with 500 rules |
| 500 rules | saved in 157 ms; first popup card at 298 ms (median) |
| 600 rules (gaps lane) | first card 535 ms; search 178 ms; toggle 138 ms |
| Package | 1,252,011 B stored, 360,348 B deflated |

Timings were measured while other lanes were running Chrome; they are medians and noisy.

### Checked and sound

**Security:**
- **XSS:** every new popup, options and DevTools panel sink (group chips and select, history, captures, import report) escapes through `SpliceTapCommon.escapeHtml`; a hostile group name rendered as text.
- **Importers:**
  - Injecting `__proto__` and `constructor.prototype` at every object pollutes nothing.
  - 5000-deep nesting takes 0.4 ms; an XML entity bomb is harmless.
  - A catastrophic regex produces no rule.
  - Imported rules still pass the schema check and the ReDoS probe.
- **Hooked built-ins (PER-2):** about 400 hooked built-ins saw no other site's rule data.
- **Nonce replay:** replaying "ready" and reusing an about:blank window both stay closed.
- **Capture and export:** Capture never sees Set-Cookie or Authorization; export leaves out history and runtime fields.
- **No unexpected code or network access:** no network calls beyond pass-through and patch fetches; `npm audit --omit=dev` reports 0.
- **Background message filtering:** history, groups, `setRules`, `resetAll`, captures and toggle messages are refused from content scripts.

**Interception:**
- **XHR mocked 3xx:** async and sync, 303 and POST→GET, `responseURL`, the loop limit.
- **EventSource:** the stand-in object, `close()` during a hold or delay, SSE parsing, and block, delay and redirect.
- **Early hold:** its release paths and the XHR timeout budget.

**Groups and history:**
- **Groups:** the relay is scoped to interceptor rules, `isRuleEffective`, and Try a URL's `effective`.
- **History:** recorded only on content changes, with the 24-hour grace period, Undo in place and byte trimming.

**Lifecycle and UI:**
- **Chrome 120:** `minimum_chrome_version: 120` is justified by the APIs used and was verified live.
- **Service worker:** no exceptions; idle-out and wake are reliable.
- **Upgrade and rollback:** both keep every rule.
- **Editor and popup:**
  - the whole-site guard works;
  - bad-regex errors are precise;
  - new rules default to any method;
  - Try a URL names the earlier winning rule;
  - 25,000-item mocks are served;
  - pages load in 69 ms with 10 MB of rules.

### Direction

1. **Chrome DevTools is now the main competitor, not Requestly.**
   - Since Chrome 144/145, DevTools blocks, throttles and overrides individual requests itself.
   - SpliceTap's lasting value is what DevTools lacks:
     - rules that persist and apply without DevTools open;
     - scenarios as switchable groups;
     - patching the real response;
     - GraphQL matching;
     - call filters and chaos mode;
     - importers.
   - Position it as a persistent scenario switcher, and prioritise GAP-1 and GAP-15 over new rule types.
2. **Features are ahead of distribution.**
   - About 23K lines and zero installs; all validation so far has been synthetic.
   - Freeze features. Fix the blockers below and ship 0.1.0 to the Chrome Web Store and Edge, so real users rank the rest.
3. **"Local-only, no account" no longer sets SpliceTap apart on its own,** now that Requestly sells git-backed local projects.
   - Lead instead with "pages can't read your rules", but only once SWS-1 is truly fixed.
   - Also lead with a small permission set and readable source.
   - Make sharing rules as files first-class (GAP-6, GAP-9).
4. **The rule channel has now been recorded as fixed three times and reopened each time.**
   - Patching the event handshake again is the weak plan.
   - Fix it structurally:
     - deliver state over a channel a page cannot subscribe to before the extension does;
     - send each frame only the rules that can apply to it;
     - edit other origins' rules only on extension pages (SWS-1, SWS-2, REL-7).
   - Pin the attack described in SWS-1 as an e2e test, so the next regression fails CI rather than an audit.

### Recommended order

1. **Before submitting** (blockers):
   1. SWS-1, SWS-2 and SWS-5 — one structural fix for the rule channel and the editor.
   2. BUG-1.
   3. REL-6.
   4. SWS-3.
   5. Decide SWS-4.
   6. REL-2, and pin the browser.
   7. REL-4: version 0.1.0.
   8. REL-15 and DOC-3 to DOC-7.
   9. REL-17: store graphics.
2. **Same release, cheap:**
   - BUG-2 to BUG-6;
   - REL-10, REL-11, REL-12 and REL-14;
   - a plain `npm audit fix`;
   - GAP-3, GAP-4, GAP-7 and GAP-18.
3. **v0.1.x:**
   - REL-3 (CI, with the SWS-1 attack pinned), REL-7 and REL-8;
   - GAP-1, GAP-2, GAP-5, GAP-6, GAP-9 and GAP-10.
4. **Later:** the remaining Low items and gaps.

## Fix pass — 4 December 2026

**Branch:** `claude/V0.0.1`, from `e2b4589` (the fifth-pass audit), merged into `V0.0.1` by pull request.
**Scope:** every fifth-pass defect, plus DOC-3–7 and DOC-9. Product gaps only where the same code changed (GAP-8's error message).
**How:** the structural security work (SWS-1/2/4/5, BUG-1, REL-6/7/9/13/14) was done on the branch. Five lanes (importers, release tooling, docs and store, interceptor, editor and history) worked in separate worktrees. Each lane diff was reviewed before merging, and each push was gated on unit tests, ESLint, the manifest validator and the bundle check.

### Results at the head of the branch

| Check | Result |
|---|---|
| Unit tests | 2261 / 2261 pass, 44 suites (2107 at the audit) |
| ESLint | clean |
| Manifest validator | passes (v0.1.0) |
| Content-script bundles | up to date (`node scripts/build-bundles.js --check`) |
| e2e, Chrome for Testing 158 (headless) | 795 pass · 0 fail · 1 skip of 796, 36 suites, 582 s |
| e2e, Chrome for Testing 148 (headless, Puppeteer's pinned) | 795 pass · 0 fail · 1 skip of 796, 36 suites, 577 s |
| e2e, Chrome for Testing 120 (headful under Xvfb, the manifest's minimum) | 795 pass · 0 fail · 1 skip of 796, 36 suites, 597 s |

The skipped test is skipped by design: `tests/e2e/feat-editor.e2e.test.js` captures the save message at the page boundary on the options page only, because the overlay's isolated world cannot be observed that way.

### Status of every finding

| ID | Sev. | Status | Commit(s) | Proof |
|---|---|---|---|---|
| SWS-1 | Critical | Fixed | `49f50c5` | Rules stay in the relay's isolated world (`src/rule-oracle.js`). The page side gets summary flags and asks one question per request. `tests/e2e/sws1-rule-channel.e2e.test.js` pins the finding's slow-iframe race: the parent pre-subscribes and reads no rule data. |
| SWS-2 | High | Fixed | `49f50c5` | The in-page editor is `options/embed.html`, framed in a closed shadow root and opened with a one-shot, tab-bound session. `tests/e2e/sws2-editor-frame.e2e.test.js`, `tests/sws-editor-session.test.js`. |
| SWS-3 | High | Fixed | `39bd9ce`, `96d056f` | PRIVACY.md covers webRequest, drafts, HAR, history, groups and code responses. |
| SWS-4 | High | Fixed | `96d056f`, this pass's last code commit | Code responses run through `chrome.userScripts` (USER_SCRIPT world). Nothing is compiled in the page, and the page never holds the code. `tests/sws4-code-responses.test.js` (24), `tests/e2e/sws4-code-responses.e2e.test.js` (3; also run on Chrome 120). Needs the user's "Allow User Scripts" (Developer mode before Chrome 138). |
| SWS-5 | Medium | Fixed | `49f50c5` | Content scripts may send only `getRules`, `logInterception`, `logInterceptionBatch` and `logCapture`. `tests/sws-editor-session.test.js`, `tests/e2e/fix-background.e2e.test.js`. |
| SWS-6 | Low | Fixed | `e0055ff`, `5cb97df` | No window flag. The wrappers and `Function.prototype.toString` read as native and have no `prototype`. `x-splicetap-rule` is an opaque hash of the rule id. `tests/sws-bug-interceptor.test.js`, `tests/e2e/sws-bug-interceptor.e2e.test.js`. Residual: per-instance XHR methods are own properties, and a mocked response still carries `x-splicetap: true` by design. |
| SWS-7 | Low | Fixed | `3ee0489` | A quantified group with overlapping alternatives is refused before the probe. No regex runs on a URL over 8192 characters (2048 in the observer). The check is conservative: `(foo\|foobar)+` is refused too. `tests/sws-bug-interceptor.test.js`. |
| BUG-1 | High | Fixed | `49f50c5` | `fetch()` and `send()` copy init, headers and body at the call. `setRequestHeader` after `send()` throws. `tests/bug1-snapshot.test.js`. |
| BUG-2 | Medium | Fixed | `49f50c5`, `53875d0` | The editor is an extension page, so Versions and Restore reach the background. The e2e now drives the real background instead of stubs (`tests/e2e/b3-editor.e2e.test.js`). |
| BUG-3 | Medium | Fixed | `36f1108` | `tests/sws-bug-interceptor.test.js`. e2e: a POST through a mocked 307 arrives as a POST with its body. |
| BUG-4 | Medium | Fixed | `d538925` | `tests/b3-importers.test.js`, `tests/b3-ui.test.js`. |
| BUG-5 | Medium | Fixed | `d538925` | `tests/b3-importers.test.js`. |
| BUG-6 | Medium | Fixed | `891e4c6` | TimeoutError, a custom reason and a string reason, in unit and e2e tests. |
| BUG-7 | Low | Fixed | `72fb51d` | `tests/b2-network.test.js`. |
| BUG-8 | Low | Fixed | `d538925` | `tests/b3-importers.test.js`. |
| BUG-9 | Low | Fixed | `d538925` | `tests/b3-importers.test.js`. |
| BUG-10 | Low | Fixed | `0b1c279` | `tests/b3-editor.test.js`. |
| BUG-11 | Low | Fixed | `44646f9` | `tests/b3-background.test.js`. |
| BUG-12 | Low | Fixed | `aaa322b` | `tests/fix-interceptor-2.test.js`, `tests/sws-bug-interceptor.test.js`, e2e. |
| REL-2 | High | Fixed | `9d1497b` | `tests/e2e/b3-ui.e2e.test.js`; the full e2e suite is green on 158, 148 and 120. |
| REL-3 | Medium | Fixed in the repo; owner steps remain | `0602f9e`, `446cb2a`, `35daad3`, `d00f9c6` | CHANGELOG; `build.sh` and `npm run build` run the install-from-ZIP e2e; `npm audit fix` without `--force` (33 → 28 advisories, all dev-only, critical cleared). GitHub Actions CI covers Chrome 120 and stable. Tags, releases and branch protection are the owner's to set. |
| REL-4 | Medium | Fixed | `5c0b397`, `33a09f7` | Version 0.1.0; `dist/splicetap-v<version>-<shortsha>.zip` plus `.sha256`. `tests/package-extension.test.js`. |
| REL-6 | High | Fixed | `15afa81` | Mutations read through throwing readers. A failed start-up read leaves applied state alone and retries. `tests/rel-storage.test.js` (20). |
| REL-7 | Medium | Partly fixed | `49f50c5`, `27f9b12` | The editor no longer loads into pages: 231 KB → a 9 KB overlay. One file per world. The page world no longer loads the matcher (281 KB → 211 KB) and holds no rule data. Per-frame cost is unchanged, though, because the relay now carries the matcher (20 KB → 96 KB). See *Measurements*. Left: scope the relay's rule set to the frame, or load the matcher only when a frame has rules. |
| REL-8 | Medium | Fixed | `08f34c8`, `afd170c` | Settings → About: version, redacted "Copy diagnostics", "Report a bug". `tests/rel8-support.test.js`, `tests/e2e/rel8-support.e2e.test.js`. |
| REL-9 | Low | Fixed | `15afa81` | Stored schema version 3 with an ordered migration hook. Newer data is neither applied nor changed. `tests/rel-storage.test.js`. |
| REL-10 | Low | Fixed | `446cb2a` | `build.sh` is mode 100755. |
| REL-11 | Low | Fixed | `5c0b397` | `engines.node >=20.19`, `.nvmrc`, browserslist `Chrome >= 120`. |
| REL-12 | Low | Fixed | `0602f9e` | CONTRIBUTING: clone URL, `npm ci`, lint and e2e steps; stale references removed. |
| REL-13 | Low | Fixed | `49f50c5` | A sandboxed frame without `allow-scripts` logs 1 blocked-script error instead of 4 (measured). |
| REL-14 | Low | Fixed | `15afa81` | `/quota/i` matches both wordings. `tests/rel-storage.test.js`. |
| REL-15 | Low | Fixed | `5c0b397`, `afb5821` | "Seven rule types" in the manifest, package.json and website. |
| REL-16 | Low | Fixed | `33a09f7` | Deflated entries with fixed timestamps; two builds are byte-identical. |
| REL-17 | Low | Fixed; upload is the owner's | `146a7d5` | `store/`: three 1280×800 screenshots, a 440×280 tile, and the generator `scripts/store-assets.js`. The 128 px icon is padded. |
| REL-18 | Low | Partly fixed | `95f5d7b`, `15afa81` | A project-specific `.gitignore`; no unconditional `console.log`. Kept deliberately: `.impeccable/config.json`, a design-lint config with reasoned exceptions. Not done (no history rewrite, no churn): the audit documents stay in the root, because `docs/` is the published website. The batch-named test files keep their names. |
| DOC-3 | — | Fixed | `afb5821` | Website: seven types, real line count, reach and timing claims corrected. |
| DOC-4 | — | Fixed | `afb5821` | Links to Discussions and empty Releases removed. |
| DOC-5 | — | Fixed | `afb5821` | README reach statements match the reach table. |
| DOC-6 | — | Fixed | `afb5821` | README data model and structure tree. |
| DOC-7 | — | Fixed | `afb5821` | PARITY.md importers and template count. |
| DOC-9 | — | Fixed | `afb5821` | README states which imports skip duplicates. |
| GAP-8 (part) | — | Fixed (message only) | `15afa81` | The quota error is the friendly message (REL-14). A usage meter and `unlimitedStorage` are not in scope. |

**Found and fixed in this pass:**
- The e2e harness could not launch Chrome before 126. Puppeteer's `enableExtensions` uses CDP `Extensions.loadUnpacked`, so the CI workflow's Chrome 120 job would have hung. Below 137 it now loads with `--load-extension`.
- Chrome 120's headless mode does not route mouse input into the in-page editor's frame. Blink hit-tests the frame, but the event stays in the page; plain cross-origin iframes are unaffected. The same click lands under a real display (Xvfb), so users are not affected. `SPLICETAP_E2E_HEADFUL=1` runs the suite headful, and the CI workflow's 120 job uses it under `xvfb-run`. F4's open-page test and the SWS-4 e2e reload the page below Chrome 135.
- The DevTools panel's narrow layout was keyed to the window's width. Real users with classic scrollbars (Windows, Linux) lose about 25 px of the list to them, so in a panel just over 560 px the URL column shrank to about 80 px. This was found by the headful run, on 158 as well as 120, and predates this pass. The breakpoint is now a container query on the list's own width (526 px, unchanged with overlay scrollbars).
- Also found by the headful run: in the light theme, a neutral chip (method, pending or neutral status, rule type) on a hovered row was 4.39:1. The chip text is now `#526274` (4.8:1 or better) in the panel and the popup.
- The page note about user scripts now names Developer mode for Chrome before 138, and says to reload open pages on Chrome before 135, which has no `userScripts.execute`.
- `feat-network` e2e flake, also present at `e2b4589` (about 1 run in 5): fetch-after-save raced the un-awaited tab broadcast. The tests now wait for the rule to reach the page (`h.waitForRulesInPage`).

### Measurements (20 iframes, 0 rules; 30 runs × 3 trials, medians)

| | No extension | `e2b4589` (audit) | Branch head |
|---|---|---|---|
| Page-world script per frame | — | 281 KB | 211 KB |
| Relay script per frame | — | 20 KB | 96 KB |
| Extra per top-level page | — | 231 KB (editor) | 9 KB (overlay) |
| Load | 113–133 ms | 172–202 ms | 169–194 ms |
| Script time | 0 ms | 22.7–26.6 ms | 22.9–27.0 ms |
| JS heap | 8.2 MB | 14.0 MB | 14.1 MB |
| Blocked-script errors, sandboxed frame | 0 | 4 | 1 |

A CPU profile at the head puts the per-load cost at about 16 ms in the relay and 12 ms in the page world. The rest is Chrome's own extension bindings. About 3 ms of the relay's 16 ms is the matcher's load.

### Chrome Web Store go/no-go, after the fix pass

| Item | Status | Note |
|---|---|---|
| User data handled securely | ✅ | SWS-1, SWS-2, SWS-5 |
| Privacy policy accurate | ✅ | SWS-3 |
| No remote or evaluated code | ✅ | SWS-4: the user's own code runs through the User Scripts API |
| Permissions justified | ✅ | PERMISSIONS.md, including `userScripts` |
| Version identifies the build | ✅ | 0.1.0, ZIP named with the commit |
| Screenshots and promo tile | ✅ | `store/` |
| Tests pass on current Chrome and the minimum | ✅ | 158, 148, 120 |
| CI; tagged, reproducible artifact | ⚠️ | Reproducible ZIP ✅. CI (`.github/workflows/ci.yml`) is green on this branch: Chrome 120 and stable, run 47281847078. Tag `v0.1.0` after merge. |
| Broad host access / MAIN world / all frames | ⚠️ | Expect Extended Review (CWS-1) |

**Verdict: go, after the owner's steps.**
1. Merge.
2. Tag `v0.1.0` and build the ZIP from the tag.
3. Upload it with the `store/` assets and the PERMISSIONS.md justifications.

## Sixth pass — real browsers on real sites (5 December 2026)

**Branch:** `claude/loving-wozniak-y6fj82`, stacked on `claude/V0.0.1` (pull request #1).
**Scope:** SpliceTap 0.1.0 against live sites and public APIs, plus a feature comparison with Requestly. The comparison is limited to the extension and local workflow: no cloud features and no Insert Script.
**How:** five lanes ran at once, each driving the real unpacked extension in Chrome for Testing 158, 148 and 120 (headful under Xvfb where the UI was clicked):
- A: does it break real sites when no rule matches;
- B: every rule type on real site traffic;
- C: HTTP fidelity against public APIs;
- D: the real user tasks, driven through the UI;
- E: the Requestly comparison.

Every observation was compared with the same Chrome without the extension (`launchBaseline()`). A lane reported a bug only after reproducing it at least twice; lanes A to C also reproduced theirs on all three Chrome versions. The coordinator then re-ran 11 of the reproductions (marked ✔ below), and all 11 reproduced.
**Sites:** Wikipedia (page previews, search), GitHub (strict CSP and Trusted Types, Turbo navigation), MDN, Hacker News and its Algolia search, Excalidraw (a site run by a service worker), and Wikimedia EventStreams (SSE). Plus echo.websocket.org, httpbin, jsonplaceholder, dummyjson, reqres, the Rick and Morty REST and GraphQL APIs, and the Countries GraphQL API.
**Harness:** `tests/real/` (`npm run test:real`): the e2e harness plus an HTTPS proxy and a baseline browser without the extension. It needs network access, so it is not part of `npm test`, the e2e suite or CI.

### Verdict

- **Nothing broke a real site:** no S1 was found. With no matching rules, all six sites work the same as without the extension. That holds with 0 rules, with 200 non-matching rules and with the extension paused. SSE, WebSocket, streamed downloads and the back/forward cache are unaffected. 183 fetch and XHR probes match the baseline exactly with zero rules (188 on Chrome 148), and so do all 188 with a DNR header rule on `*`. The extension logged no errors in any lane.
- **12 S2 defects, 20 S3 defects and 1 test-tooling defect.** They cluster in four places:
  1. the XHR patch path, which re-issues the request through `fetch` and so changes it;
  2. the fetch wrapper once any in-page rule exists;
  3. patch and matching semantics (encoded URLs, JSON numbers, `text/json`);
  4. the capture-to-mock flow, which saves a rule that is off.
- **Requestly parity:** at or ahead of Requestly for the fetch and XHR rule types. The remaining gaps are workflow and three capabilities: code that transforms the real response, URL operators (Host, Path, Equals), and full User-Agent spoofing. They are ranked below.

### Defects

✔ = re-run by the coordinator after the lane reported it. Line numbers are at `4d8bf00`.

| ID | Sev. | Defect | Where | Reproduction |
|---|---|---|---|---|
| RA-1 ✔ | S2 | A page takes `fetch` or `XMLHttpRequest` from a temporary `about:blank` iframe in its first few milliseconds, then removes the iframe. Every later call through those functions **never settles**, even with SpliceTap paused. Without the extension the fetch returns 200 and the XHR throws "Document is already detached". | The detached frame's world never gets a state, so calls take the early-hold path (`content/injected.js:1818` → `heldFetch` `:1861`; XHR `holdSend` `:3219`). The 300 ms fallback timer (`:326`) runs on the detached window, whose timers never fire. | On an https page, a head script creates an iframe, takes `contentWindow.fetch`, removes the iframe, then calls it. |
| RA-2 ✔ | S2 | With any GraphQL or payload rule enabled, `fetch(request)` reads the whole body before the native call, even when no rule matches the URL. A streaming upload (`duplex: 'half'`) is not sent until the stream closes. `request.bodyUsed` stays false, so the page can read the body, and then the real request fails with "Request object that has already been used". The same happens in the early window with 0 rules. | `handleInterceptedFetch` awaits `readBodyText` for every fetch (`injected.js:1913`); `readBodyText` calls `resource.clone().text()` (`:1000`). | `fetch(new Request(u, {method: 'POST', body: 'abc'}))`, then `req.bodyUsed`, then `req.text()`. |
| RC-2 ✔ | S2 | Once any in-page rule exists, `fetch()` **drops RequestInit members it does not list**: `targetAddressSpace` and `privateToken` (Chrome 158 and 148); `browsingTopics`, `adAuctionHeaders` and `sharedStorageWritable` on older versions. A valid `targetAddressSpace` (Local Network Access, which developers use against local servers) is silently not applied, and invalid values no longer reject. | `snapshotFetchArgs` copies only the hard-coded `INIT_KEYS` (`injected.js:1832-1834`), so the list falls behind every new Chrome. | `fetch(u, {targetAddressSpace: 'bogus'})` resolves 200 instead of rejecting. |
| RC-3 ✔ | S2 | Under a patch rule, `xhr.send(xmlDocument)` sends the text `[object XMLDocument]` as `text/plain` (HTML documents likewise). The request body is corrupted whether or not the patch then applies. | `runPatchFlow` passes the raw `send()` body to `fetchForXHR` (`injected.js:3477`, `:2886`). `fetch` has no Document body type, so it stringifies it. | POST a parsed XML Document to httpbin `/anything` with a patch rule on that URL. |
| RC-4 ✔ | S2 | Under a patch rule, a header set twice with `setRequestHeader` keeps only its last value (`X-Dup: first, second` becomes `second`). | `requestHeaders[name] = value` overwrites the first value (`injected.js:3518`). `requestHeaderList` has both values but is not what gets sent (`:2885`). | Call `setRequestHeader('X-Dup', …)` twice, then read httpbin's echo. |
| RC-6 ✔ | S2 | Under a patch rule, XHR ignores the response charset and `overrideMimeType`. Binary data read with `charset=x-user-defined` becomes U+FFFD (data loss), and latin-1 text is decoded as UTF-8. | A bare UTF-8 `TextDecoder` (`injected.js:2941`, `:3030`). | httpbin `/bytes/16` with `overrideMimeType('text/plain; charset=x-user-defined')`. |
| RC-7 | S2 | Patched and mocked XHRs fire different `progress` and `readystatechange` events from native ones:<br>- A buffered patch fires no `progress` events.<br>- A streaming response fires readyState 3 once instead of once per chunk.<br>- `loaded` counts UTF-16 units instead of bytes.<br>- `lengthComputable` is true with a total of 0 for 204, 304 and HEAD.<br>- On a streamed gzip response, `loaded` exceeds `total`.<br>- A delayed mock fires 8 `progress` events, repeating 100%.<br>- FormData uploads report 0/0. | `finishMock` (`injected.js:2546`, `:2599`), `advanceTo` (`:2403`), `deliverStreaming` (`:3024`), `scheduleMockDelivery` (`:2626`, `:2655`), `bodyByteLength` (`:1515`). | Compare event logs with and without a patch rule: httpbin `/drip`, `/encoding/utf8`, `/status/204`. |
| RC-10 ✔ | S2 | A patch never applies to JSON served as `text/json`, which is a JSON MIME type in the WHATWG spec. The rule silently does nothing. | `isJsonMime` accepts only `application/json` and `+json` (`injected.js:1465`). | httpbin `/response-headers?Content-Type=text/json` with a patch rule. |
| RC-11 ✔ | S2 | Applying a patch changes numbers it does not touch: `12345678901234567890` becomes `12345678901234567000`, `1e400` becomes `null`, and `-0` becomes `0`. IDs read with a lossless parser change. | The whole body goes through `JSON.parse` and then `JSON.stringify` (`injected.js:2040`→`:2074`; XHR `:2943`→`:2954`). The request-body patch does the same (`:1177`). | Echo `{"id":12345678901234567890}` through a patch of an unrelated key. |
| RB-2 ✔ | S2 | A URL pattern with non-ASCII text, written as the address bar shows it (`*/wiki/São_Paulo`), **never matches the request a page actually sends**: the browser sends `S%C3%A3o_Paulo`. "Try a URL" says it matches. On Wikipedia, page previews showed the real text instead of the mock. | `matchUrl` compares the pattern and the URL literally (`src/matcher.js:711-737`). Try a URL tests the text as typed (`service_worker/background.js:1509`). The schema rejects non-ASCII patterns only for network rules (`src/rule-schema.js:919`). | Mock `*/anything/São_Paulo`, then `fetch('/anything/' + encodeURIComponent('São_Paulo'))`. |
| RD-1 ✔ | S2 | "Mock" or "Patch" on a captured response **saves the rule switched off**, and nothing the user can see says so. The "(off)" toast appears in the popup, which closes as the editor opens. "Rule enabled" sits at the bottom of the editor, below the fold, and "Rule saved" gives no hint. The headline capture-to-mock flow looks as if it worked and does nothing. | `popup/popup.js:3004` (`enabled: false`); toast at `:3042`; `handOffToEditor`. | Popup → Data → record → reload → Mock on a capture → edit the body → Save → reload: the real response comes back. |
| RD-3 | S2 | In forced-colours mode (Windows High Contrast), the popup's row action icons are always shown and cover the rule's chips and URL. | `popup/popup.css:2332`. | `emulateMediaFeatures([{name: 'forced-colors', value: 'active'}])` on the popup with rules. |
| RC-1 | S3 | Once any in-page rule exists, `fetch()` can throw **synchronously** instead of returning a rejected promise: an init with a throwing getter, or a throwing Proxy, escapes `fetch(…).catch()`. With a conditional rule, bad arguments reject with internal messages ("Cannot use 'in' operator…", "Failed to execute 'clone'…") instead of Chrome's. This is a side effect of the BUG-1 fix. Lane A's RA-4 is the same defect. | `snapshotFetchArgs` runs outside the promise (`injected.js:1822`); `readBodyText` runs before native validation (`:989-1000`). | `fetch(u, {get method() { throw new RangeError('x') }}).catch(() => {})` throws. |
| RA-3 | S3 | An `EventSource` created before the first state arrives stays a stand-in for its whole life:<br>- its events have `isTrusted: false`;<br>- `EventSource.prototype.close.call(es)` throws;<br>- it carries own `close`, `addEventListener` and `on*` properties, which bypass later prototype patches such as zone.js's.<br>An early XHR fires `loadstart` after `send()` returns. | `openEventSource` returns the stand-in and never swaps it (`injected.js:3624-3635`, `:3684`, `:3740`); `holdSend` (`:3219`). | `new EventSource(...)` from a head script, with 0 rules. |
| RA-5 | S3 | The `EventSource` wrapper is not masked: `EventSource.toString()` prints SpliceTap's source on every page, even when paused. SWS-6 is recorded as fixed for "the wrappers". | `EventSourceWrapper` (`injected.js:3563`, installed `:3574`) is never passed to `maskNative` (fetch is at `:1857`, XHR at `:2177`). | `String(EventSource)`. |
| RA-6 | S3 | The masking is per frame: `iframe.contentWindow.Function.prototype.toString.call(top.fetch)` prints the wrapper's source. This is the usual bot-detection and anti-tamper check, so SpliceTap users can be flagged even when it is paused. | The `nativeSources` registry and the replaced `toString` belong to each frame separately (`injected.js:204-224`). | Call one frame's `toString` on another frame's `fetch`. |
| RA-7 | S3 (perf.) | The first fetch or XHR in every frame blocks the main thread for 20–43 ms with 50 regex rules, against about 1 ms without them. Every regex rule's catastrophic-pattern timing probe runs again in each frame. | The matcher cache is per frame (`src/matcher.js:130`). `isCatastrophicRegex` (`:561`, `:629`) runs at the first request (`src/rule-oracle.js:188`), although the background already checked the same patterns at save. | Time the first `fetch()` with and without 50 regex rules. |
| RB-1 ✔ | S3 | "Try a URL" says a header or query-parameter rule with a path-anchored regex (`/^\/anything\/x/`) matches. The network layer only sees absolute URLs, so the rule is never applied, and it saves without a warning. | `urlFormFor` falls back to the absolute form (`background.js:2347`); `explainUrl` also tries the relative form (`matcher.js:1201`). | A headers rule `/^\/anything\/rb1/` on httpbin: the header never arrives. |
| RB-3 | S3 (docs) | On a site run by a service worker (Excalidraw), files the worker serves from its cache bypass block, redirect and header rules. This is Chrome's behaviour, and the log and hit counts report it correctly, but README's reach table does not say so. | README "What each rule type reaches". | Block `index-*.css` on excalidraw.com with "all requests" ticked: it still loads, from the service worker. |
| RC-5 | S3 | Under a patch rule, an XHR's non-standard method is upper-cased (`open('patch')` goes out as `PATCH`). httpbin then answers 200 instead of 405, which hides an app bug. | `requestMethod = String(method).toUpperCase()` (`injected.js:3091`). | `open('patch', …)` with and without a patch rule. |
| RC-8 | S3 | A patched or mocked XHR's `responseXML` has the page's URL, not the response's, so relative links in it resolve against the page. | `buildDocument` uses `DOMParser` (`injected.js:1565`). | `responseXML.URL` for httpbin `/xml`. |
| RC-9 | S3 | A patched XHR reports `statusText` "OK" whatever the real status text was, including a real 404 over HTTP/2, where it is `""`. The fetch path keeps the real value. | `real.statusText \|\| 'OK'` (`injected.js:2972`). | jsonplaceholder 404 with a patch rule. |
| RC-12 | S3 | Patched and mocked XHRs carry enumerable own properties (`status`, `responseText`, …), so `JSON.stringify(xhr)` and `Object.assign` copy the whole response. A delay rule with `xhr.timeout` set adds an own `timeout`. Mocked Responses have own `url`, `type` and `clone`. | `setState` sets `enumerable: true` (`injected.js:2287`), as do `passTimeoutBudget` (`:2497`) and `overrideResponse` (`:1347`). | `Object.keys(xhr)`. |
| RC-13 | S3 | A mocked 204, 304 or HEAD response has `body === null`; Chrome's real ones have an empty stream, so `res.body.getReader()` throws only when the response is mocked. | `buildMockResponse` (`injected.js:1314`); HEAD path (`:2130`). | Mock a 204 and call `res.body.getReader()`. |
| RD-2 | S3 | A mock body's keys come back alphabetised, because `chrome.storage` sorts object keys, so the served JSON's key order differs from what the user typed. | Static bodies are stored as parsed objects in `chrome.storage.local`. | Save the body `{"zebra":1,"apple":2,"mango":3}`: it is served as `{"apple":2,"mango":3,"zebra":1}`. |
| RD-4 | S3 | In the popup, a rule's name shrinks to about 3 characters ("Mock…") beside its DISABLED and type chips. | `popup/popup.css`, rule row: the chips take priority over the name. | A disabled query-parameter rule named "Mock user profile API". |
| RD-5 | S3 | A long rule name makes the popup's rule list scroll sideways (`scrollWidth` 585 in a 380 px popup). | `popup/popup.css`, rule row. | An 88-character name: `.rules-list` `scrollWidth` is 585 against a `clientWidth` of 380. |
| RD-6 | S3 | After Try a URL → Check, a save error scrolls the dialog 170 px, hiding its title and close button. | `showError` calls `scrollIntoView` (`src/rule-editor.js:1822`) after the Check result has made the backdrop scrollable (`:471-480`). | New rule → name → Try a URL → Check → set the URL to `/api/(users/` → Save. |
| RD-7 | S3 | The page behind the in-page editor still scrolls (no scroll lock). | `content/overlay.js` sets only `document.body.inert`. | Open the editor on Wikipedia and use the mouse wheel over the backdrop: `scrollY` goes from 0 to 500. |
| RD-8 | S3 | At 200% zoom the editor's Save and Cancel are below the fold. They are reached only by scrolling the backdrop, which gives two nested scrollbars. | The editor panel keeps a minimum height instead of fitting the viewport (`src/rule-editor.js`, `.tm-backdrop`). | A 640×360 CSS viewport (1280×720 at 200%): Save sits at y = 401–433. |
| RD-9 | S3 (UX) | A headers rule does not touch the page load itself unless "Pages" is ticked, and the editor does not say so. "Add a header and check it on httpbin.org/headers" fails at the first try. | Header rule resource types in the editor (`src/rule-editor.js`). | Set a request header and load `https://httpbin.org/headers`. |
| RD-10 | S3 | The bad-regex message repeats itself and shows a trailing `/i` the user never typed: "Invalid URL pattern: Invalid regex: Invalid regular expression: /api/(users/i: Unterminated group". | The validation message wraps the browser's `RegExp` error, which prints the compiled flags. | URL `/api/(users/`. |
| TT-1 | tooling | `tests/e2e/harness.js` `waitForRulesInPage` times out once a code response has run in the page. The USER_SCRIPT world is a second isolated context with the extension's origin, and the helper takes the first one it finds. | `tests/e2e/harness.js` (`waitForRulesInPage`). | Lanes B and C worked around it by checking every isolated context. |

**Re-confirmed on real sites:**
- known gaps GAP-1, GAP-2, GAP-4, GAP-5, GAP-7, GAP-9, GAP-10 and GAP-19;
- the REL-7 per-frame cost: MDN content loaded 30–60 ms later;
- the REL-13 single error in a sandboxed frame;
- the SWS-6 residual (per-instance XHR methods).

**Not filed:** every fetch error's stack now starts with a `main-world.bundle.js` frame, as it would with any wrapper, so error trackers attribute those errors differently. Speculation-rules prerendering could not be tested, because Puppeteer disables it.

### What held up on real traffic

- **Rule types.** Every rule type did what README says, judged by what the site's own UI showed:
  - Wikipedia previews: static, patch and code mocks, `patchStatus`, delay and block. Live rule changes reached open tabs.
  - GitHub: mocks during Turbo navigation; code responses under GitHub's strict CSP; image and script blocking; stylesheet redirect, including a regex redirect with `$1-$2`. Stripping CSP was refused.
  - GraphQL: `operationName` matching (in the body, inside the query, batched, over GET) and nested patching.
  - EventSource: mock, delay, block and redirect.
  - WebSocket: an "all requests" block works.
  - `sendBeacon`: blocking works.
  - Request side: request bodies, query parameters and request headers, checked against what the server received.
- **Capture to mock.** Captured responses replayed byte-identical; a page served from a capture kept GitHub working with the real host blocked.
- **Accessibility.** axe found 0 violations on the popup (three tabs, with 0, 1 and 50 rules), on the in-page editor over GitHub (five rule types), on the options page at 1280, 800, 640 and 320 px, and on the real DevTools panel.
- **Performance** (Chrome 158, medians of 3):
  - with 200 non-matching rules, each `fetch()` costs 0.13 ms more;
  - a streamed `/drip` gets its headers about 45 ms later, and its chunks then arrive on the baseline's cadence;
  - the JS heap grows by 0.5–0.7 MB on Hacker News;
  - bfcache restores 4 of 4 sites, as in the baseline.

### Requestly parity: ranked gaps (scope: extension and local workflow; no cloud features, no Insert Script)

Requestly's side comes from its public documentation, as quoted in search results; its docs host could not be fetched from the test environment. Items marked † are not verified against Requestly. Effort: S ≤ 1 day, M 1–3 days, L > 3 days.

| Rank | Gap | SpliceTap today | Effort | Design that fits SpliceTap |
|---|---|---|---|---|
| P6-1 | Transform the **real** response with code (status, headers, body, JSON in; result out) | ◑ code responses see only the request (`src/code-bridge.js:32`); patch mode covers declarative changes | M | `response.codeInput: 'real'`: injected.js makes the real request (the patch path already does), then calls the user-script bridge with `{request, response}`. Large bodies above a cap pass through; binary bodies only when asked for. |
| P6-2 | One-click Mock, Patch, Block or Delay from a request seen in DevTools; bulk mock | ✗ the panel lists only requests a rule handled (`devtools/devtools.js:5`); capture must be armed first | M | An "All requests" tab built on `chrome.devtools.network.onRequestFinished` and `getContent()` (no new permission). Row actions open the existing editor session, pre-filled; multi-select gives bulk mocks; auth headers are redacted. |
| P6-3 | "Why didn't it match" for real requests (near misses) | ◑ per-rule Try a URL is ahead of Requestly, but nothing starts from a real request nothing handled (GAP-2) | S on top of P6-2 | Run `explainRuleMatch` for each rule against the entry, and show the closest three rules with the condition that failed. |
| P6-4 | Per-tab badge and a "fired on this tab" list | ◑ global badge (`background.js:430-457`); the popup shows only "This tab: N intercepted" (GAP-5) | S | Per-tab hit counts where interceptions are logged, `setBadgeText({tabId})`, cleared on navigation, and an expandable list in the popup. |
| P6-5 | URL operators: Host, Path or full URL × Equals, Contains, Regex or Wildcard; case-sensitive regex | ◑ one pattern whose kind is inferred from its syntax (`src/matcher.js:629-705`); regex always ignores case (`:648`) | M | Optional `match.urlKey` and `match.urlOperator`, compiled to the existing matcher kinds, plus an exact-match kind. DNR maps them to `requestDomains` and an anchored `regexFilter`. Keep `pattern` for existing rules, and update the Requestly importer (GAP-18). |
| P6-6 | Import from a file, including HAR as mocks, and drag-and-drop | ✗ paste only (GAP-9) | S | A file input and drop zone on the options page, feeding the existing import path. New `src/importers/har.js`: one mock per unique method and URL, auth headers stripped, sizes capped. |
| P6-7 | Replace String rule | ◑ only through a regex redirect; the importer approximates it | M | `redirect.mode: 'replace'` with `{from, to, regex}`. In-page through the redirect path; network through DNR `regexSubstitution`. |
| P6-8 | Full User-Agent: header, `navigator.userAgent`, `userAgentData`, `Sec-CH-UA*`, and device presets | ◑ header only, through templates | M | DNR sets `User-Agent` and the `Sec-CH-UA*` headers (†: confirm Chrome lets DNR change them). A MAIN-world getter override, scoped to the rule's page domains and masked like fetch. A preset picker. This would put SpliceTap ahead of Requestly (†). |
| P6-9 | Scenario switching | ◑ groups switch on and off; nothing is mutually exclusive or named (GAP-15) | S–M | Named scenarios applied atomically in one storage mutation (so one DNR sync), a popup selector, and a keyboard shortcut. |
| P6-10 | No storage ceiling | ◑ `storage.local` is capped at 10 MB (GAP-8) | S | `unlimitedStorage` (no install warning) and a usage meter. |
| P6-11 | Remove CSP or `X-Frame-Options` | ✗ refused by design (S-3) | S | Allow it per rule only from the editor, behind a Settings opt-in and with a visible "unsafe" badge. Imports always strip it. |
| P6-12 | Edge: tested and listed | ◑ expected to work, not tested | S | Run the e2e suite against Edge and publish to Edge Add-ons. |
| — | Mock non-fetch bodies (scripts, CSS, HTML) | ✗ | L | Probably out of scope: MV3 cannot rewrite those bodies without a proxy. A `data:` redirect for small text needs testing first (†). |

**Out of scope:**
- **Cloud features:** team workspaces, shared lists, sync, hosted mock servers and the API client.
- **Insert Script:** excluded by the owner.
- **Map Local:** Requestly supports it only in its desktop app.
- **Delaying scripts, styles and images:** Requestly routes these through its own server.
- **Session video recording:** the network part of it is covered by P6-2 and HAR export.

**Already ahead of Requestly:**
- rules are never visible to page code (SWS-1);
- code responses are not subject to the page's CSP (SWS-4);
- a smaller permission set;
- delays up to 30 s;
- chaos mode, capture-to-mock, JSON merge patch and request-header conditions;
- per-condition Try a URL with shadowing;
- rule history;
- importers for four tools.

### Documentation found stale in this pass

| ID | Where | Correction |
|---|---|---|
| DOC-10 | PARITY.md line 3 | Says 0.0.1; the manifest is 0.1.0. |
| DOC-11 | PARITY.md: the dynamic-JS row, verdict item 4 and the closing table | Says code responses "run in the page" and can be blocked by its CSP. Since SWS-4 they run as user scripts and need "Allow User Scripts". |
| DOC-12 | PARITY.md verdict | "Delay and mock act only on fetch/XHR": EventSource is covered too. |
| DOC-13 | PARITY.md header | Says every "cannot" claim is pinned in `tests/e2e/parity-limits.e2e.test.js`; that file holds only a placeholder test. Pin the current limits there: code cannot read the real response, the User-Agent rule changes the header only, import is paste-only. |
| DOC-14 | REQUESTLY-ANALYSIS.md permissions paragraph | Leaves out `userScripts` and the optional `webRequest`. |
| DOC-15 | README reach table | No row for responses served by a service worker (RB-3). |

### Proposed fix lanes (for the owner to choose)

| Lane | Items | Main files |
|---|---|---|
| 1. Fetch and EventSource wrapper | RA-1, RA-2, RC-1, RC-2, RA-3, RA-5, RA-6, RA-7 | `content/injected.js`, `src/rule-oracle.js` |
| 2. The XHR patch path | RC-3, RC-4, RC-5, RC-6, RC-7, RC-8, RC-9, RC-12, RC-13 | `content/injected.js` (`fetchForXHR`, `runPatchFlow`, the mock delivery code) |
| 3. Patch and matching semantics | RC-10, RC-11 (a lossless JSON patch), RB-2 (normalise percent-encoding), RB-1, RD-2 | `content/injected.js`, `src/patch.js`, `src/matcher.js`, `src/rule-schema.js`, `src/storage.js` |
| 4. UI | RD-1, RD-3 to RD-10 | `popup/`, `src/rule-editor.js`, `options/embed.css`, `content/overlay.js` |
| 5. Docs and test tooling | RB-3, DOC-10 to DOC-15, TT-1 | README, PARITY.md, REQUESTLY-ANALYSIS.md, `tests/e2e/harness.js`, `tests/e2e/parity-limits.e2e.test.js` |
| 6. Parity features | P6-1 to P6-12, in rank order | as in the table |

Every fix adds a regression test that fails on `4d8bf00`: a unit or headless e2e test where the behaviour can be reproduced locally, and a `tests/real/` test where it needs a live site.

### Status after the fix pass (7 December 2026)

Lanes 1 to 5 were fixed on `claude/loving-wozniak-y6fj82`; lane 6 (parity features) follows in a separate pull request. Every fix has a regression test that fails without it (each lane reverted its source change and watched the new tests fail). Tests: lane 1 `tests/rt-fetch-wrapper.test.js` and `tests/e2e/rt-fetch-wrapper.e2e.test.js`; lane 2 `tests/rt-json-patch.test.js`, `tests/rt-xhr-patch.test.js` and `tests/e2e/rt-xhr-patch.e2e.test.js`; lane 3 `tests/rt-matching.test.js` and `tests/e2e/rt-matching.e2e.test.js`; lane 4 `tests/rt-ui.test.js` and `tests/e2e/rt-ui.e2e.test.js`; lane 5 `tests/e2e/rt-harness.e2e.test.js` and `tests/e2e/parity-limits.e2e.test.js`.

"Live" is the original reproduction from this pass, run again against the fixed build on the live site (Chrome 158): ✔ now matches the baseline browser; ◑ fixed with the residual shown; — not re-run live (the headless test covers it).

| ID | Status | Commit | Live | What remains |
|---|---|---|---|---|
| RA-1 | Fixed | 65a64a8 | ✔ fetch 200, XHR "Document is already detached", as the baseline | — |
| RA-2 | Fixed | f089cbf | ✔ `bodyUsed` true after fetch; a stream upload leaves while open | A redirect or request-body rule that matches a streamed body still reads the whole stream before sending it on. |
| RC-2 | Fixed | f089cbf | ✔ the same RequestInit members read; invalid `targetAddressSpace` and `privateToken` reject as in the baseline | A held request uses dictionary members (e.g. `privateToken`) by reference, so a change the page makes before it leaves still applies. |
| RC-3 | Fixed | ab2eb9a | ✔ httpbin sees `<root><a>1</a></root>` as `application/xml;charset=UTF-8` | — |
| RC-4 | Fixed | ab2eb9a | ✔ `X-Dup: first, second` | — |
| RC-6 | Partly | d89ff7a | ✔ x-user-defined bytes and latin-1 text match | HTML returned as a document is not decoded by its `<meta charset>`. |
| RC-7 | Partly | 91d93f7 | ✔ event sequences match for JSON, UTF-8 text, drip, 204, HEAD and a FormData upload | On a cross-origin response that does not expose `Content-Encoding`, a gzip body's `total` is the compressed length until `loaded` passes it. |
| RC-10 | Fixed | 418a3d1 | ✔ fetch and XHR patched on `text/json` | — |
| RC-11 | Fixed | 418a3d1 | ✔ `12345678901234567890`, `1e400` and `-0` unchanged | — |
| RB-2 | Fixed | 7feeafc | ✔ all four cases mocked; Try a URL agrees | — |
| RD-1 | Fixed | 818bd97, 7218bd4 | ✔ on reqres.in: the switch is ticked, the saved rule is on, the mock is served after reload | — |
| RD-3 | Fixed | ac2d0e3 | — | — |
| RC-1 | Fixed | f089cbf | ✔ a throwing getter and a throwing Proxy reject, never throw | When the constructor refuses an init, its object members (headers, a body with its own `toString`) are read a second time by the native call. |
| RA-3 | Partly | 83f1810 | ◑ XHR `loadstart` now inside `send()`; EventSource has no own properties | An early EventSource stand-in's events have `isTrusted: false`; a held XHR's `upload.loadstart` fires after `send()` returns. Per-instance XHR methods remain (SWS-6 residual). |
| RA-5 | Fixed | 45a76e8 | ✔ `String(EventSource)` reads native | — |
| RA-6 | Fixed | 45a76e8 | ✔ cross-frame `toString` reads native for fetch, XHR and toString | A same-origin realm SpliceTap never runs in (a URL no content-script pattern matches) keeps the browser's `toString`. |
| RA-7 | Fixed | 7cbca4a | ✔ first fetch with 50 regex rules: 3.8–6.1 ms top frame, 1.0–1.2 ms iframe (was 20–43 ms) | — |
| RB-1 | Fixed | 7feeafc | ✔ the path-anchored regex header rule is refused at save, with the fix; the wildcard control still applies | — |
| RB-3 | Documented | a1c34bd | — | Chrome's behaviour; README reach table and a Known Limitations note. |
| RC-5 | Fixed | ab2eb9a | ✔ `open('patch')` gets 405, as the baseline | — |
| RC-8 | Partly | fd98e49 | ✔ `URL`, `documentURI`, `baseURI` are the response URL (patched and mocked) | URLs an element resolves itself (`a.href`, `img.src`, `form.action`) still resolve against the page. |
| RC-9 | Fixed | ab2eb9a | ✔ `statusText` "" over HTTP/2, as native | — |
| RC-12 | Partly | 78a1eea | ✔ `Object.keys(xhr)` `[]`, `JSON.stringify(xhr)` `{}`; a mocked Response has no own properties | XHR state is still own (non-enumerable) properties. |
| RC-13 | Fixed | 1aca585 | ✔ 204, 304 and HEAD mocks have a body stream | — |
| RD-2 | Fixed | e5fd159 | — | A JSON body is stored twice (`body` and `bodyText`). |
| RD-4 | Fixed | ac2d0e3 | — | — |
| RD-5 | Fixed | ac2d0e3 | — | — |
| RD-6 | Fixed | 818bd97 | — | — |
| RD-7 | Fixed | 818bd97 | — | — |
| RD-8 | Fixed | 818bd97 | — | — |
| RD-9 | Fixed | 818bd97 | — | — |
| RD-10 | Fixed | 818bd97 | — | — |
| TT-1 | Fixed | 72b8015 | — | — |
| DOC-10–15 | Fixed | a1c34bd, fd47ef8 | — | DOC-13: `tests/e2e/parity-limits.e2e.test.js` now pins 8 remaining limits. |
