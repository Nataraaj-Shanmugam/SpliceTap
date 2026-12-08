# Changelog

All notable changes to SpliceTap are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- Code on the real response (P6-1): a code response can set
  `response.codeInput: 'response'` ("Code receives: the request and the real
  response" in the editor). The request is sent first — fetch, or XHR
  re-issued as patch mode does — and the code also gets `response`
  (url, status, statusText, lower-case headers, the body as text decoded as
  the page would, and json). A bare return value is the new body with the real
  status and headers (less Content-Length and Content-Encoding);
  `{status, headers, body}` changes only the fields given; undefined keeps the
  real response. A body that is not text, is over 1 MiB or has not ended 30 s
  after its headers, a server-sent event stream (never read: it does not end),
  code that throws, times out or is unavailable, and an opaque response pass
  through unchanged, with a log note; the log says "Code (real response)". An
  `EventSource` connects natively at once, since its stream does not end.
  Absent or `'request'`
  works as before; any other value, or the field outside a code response, is
  refused by validation.
- DevTools **All requests** view (P6-2): every request the inspected tab
  finished, from `chrome.devtools.network` (no new permission), seeded from
  what DevTools already holds. Columns are method, status, type, URL
  (redacted), size and time, with a filter, Pause, Clear and "Preserve log".
  It keeps the latest 500 and empties on navigation. A row's **Mock**, **Patch** (JSON
  objects), **Block** and **Delay** save a rule switched off and open it in
  the editor over the page, pre-filled, as a capture does: Save switches it
  on. Only status, `Content-Type` and body are copied, never `Authorization`,
  `Proxy-Authorization`, `Cookie` or `Set-Cookie`. Base64 bodies are decoded
  when they are text. **Mock selected (N)** makes one mock per method and URL
  in a new group, "DevTools mocks <date time>", created switched off, with
  **Switch group on**, and says which rows it skipped and why. The group and
  its mocks are added by a new background message, `addRules` (extension
  pages only, at most 500 rules a call). It appends new rules, and
  optionally a new group, in one storage write, checking each rule as
  `setRules` checks a new one. It never writes back a stored rule, so a
  change made elsewhere at the same moment is kept.
- **Why not matched?** (P6-3) on any All requests row: the rule that handled
  the request, from the interception log, or else the three closest rules
  that are switched on, ranked by how many conditions hold and then by rule order, each with the
  conditions it fails (URL, method, header, GraphQL, payload, page domain,
  resource type, call filter; header and query rules read "applied by
  Chrome"). It runs through a new background message, `explainRequest`, for
  extension pages only, with inputs bounded as `explainMatch`'s are (a URL up
  to 4096 characters, 100 headers, a body up to 1 MiB). The panel sends a
  request body only when it is at most 64 KiB.
- Per-tab badge (P6-4): on a tab where rules fired since it last loaded, the
  toolbar badge shows how many distinct rules fired there (teal), with a
  tooltip such as "SpliceTap: 3 rules fired on this tab (12 requests); 5 rules
  on"; other tabs keep the global count. CHAOS, REC and OFF still win on every
  tab. In-page interceptions and the network observer's matches both count.
  The count resets when the tab loads a page or its URL changes (not on a
  `#fragment` change alone), lives in `chrome.storage.session` under
  `spliceTapTabHits`, and is dropped when the tab closes. No new permission.
  The popup's "This tab" line is now a disclosure button for **Rules that
  fired on this tab** (name, hit count, last URL redacted), announced when it
  opens, served by a new background message, `getTabHits` (extension pages
  only).
- Import from a file, and HAR files as mocks (P6-6): the options page has an
  **Import rules from a file** section — a file input and a labelled drop zone
  that is also a keyboard button — reached from the popup's Data tab
  (**Choose a file…**; the popup itself has no file input, since a file dialog
  closes it). It takes SpliceTap exports, every format the existing importers
  detect, and HAR. The popup's import code moved into a shared module,
  `src/import-flow.js`, so a file and a paste get the same preview,
  replace confirmation and report. The new HAR importer
  (`src/importers/har.js`) makes one mock per method and URL from fetch and XHR
  calls (optionally every type), the last response winning, copying only
  status, `Content-Type` and body (base64 text decoded), never credentials,
  with URLs redacted; bodies over 1 MiB, non-text or missing bodies and
  unservable statuses are skipped with the reason, and it stops at 500 mocks.
  The mocks go into a new group named after the file, switched off, added with
  `addRules` in one write. The DevTools helpers' `planBulkMocks` gained three
  options the importer uses (`anyResourceType`, `max`, `itemized`); DevTools'
  own results are unchanged.
- Scenarios (P6-9): a named record of which rules and groups are switched on
  ("Staging", "Offline"), applied in one step. The Rules tab has a
  **Scenario** selector with **Apply**, **Save current as scenario…**,
  **Rename** and **Delete**; choosing alone applies nothing. Applying switches
  every rule and group the scenario names in one storage write (rules, groups
  and the active id), so one network sync; rules and groups made after it keep
  their state, and deleted ones are ignored. Any switch by hand clears the
  active scenario ("Custom"). A keyboard command, "Switch to the next
  scenario", has no default key; the toolbar tooltip names the scenario in
  force. Stored as `spliceTapScenarios` and `spliceTapActiveScenario`;
  names of 1 to 60 characters, at most 50 scenarios, checked by the
  background (new messages `saveScenario`, `deleteScenario`,
  `applyScenario`, `cycleScenario`, `importScenarios`; extension pages
  only). Export adds a `scenarios` key when there are any; importing such an
  export offers **Also import its N scenarios**, with rule and group ids
  carried over to the ones stored. Older exports import as before.
- No storage ceiling (P6-10): the `unlimitedStorage` permission lifts
  `chrome.storage.local`'s 10 MB limit; Chrome shows no install warning for
  it. A usage meter, "Storage: 1.2 MB used", with rules, rule history and
  other keys (settings, groups, scenarios, stats), is in the popup's Data tab
  and on the options page (**Stored data**), measured by the background
  (new message `getStorageUsage`, extension pages only). The storage layer no
  longer warns at 80% of 10 MB; it logs only past 100 MB
  (`LARGE_STORE_WARNING_BYTES`, a sanity line), and never refuses a save.
- URL operators (P6-5): optional `match.urlKey` (`url`, `host` or `path`),
  `match.urlOperator` (`auto`, `equals`, `contains`, `wildcard` or `regex`)
  and `match.caseSensitive`, edited with the *Match* and operator selects and
  the *Case sensitive* box beside the URL pattern; the placeholder and hint
  follow the selection. The host is the host name without the port, the path
  stops before the query string, and Equals on the URL compares whole
  canonical URLs; URL and Path conditions also match a relative URL as the
  page wrote it. Without the fields a rule matches exactly as before (Auto
  reads the kind from the pattern). Header, query-parameter and all-request
  rules compile the condition for Chrome (`urlFilter`, an anchored
  `regexFilter`, `requestDomains` for Host Equals,
  `isUrlFilterCaseSensitive`); a Host or Path regex, and a Path Equals or
  Wildcard that does not start with `/`, are refused there with the reason,
  and a host or path pattern that could never match is refused everywhere.
  Try a URL and **Why not matched?** name the part and the operator
  (`The host "a.test" does not equal "b.test".`), and the regex safety check
  covers operator regexes too. The Requestly importer now maps Url, Host and
  Path × Equals, Contains, Matches and Wildcard_Matches onto these fields,
  case-sensitive as Requestly is (a regex with the `i` flag is not), instead
  of rewriting them into one pattern; a host with a port, and a host or path
  regex on a rule Chrome applies, keep the whole-URL rewrite. It also warns
  when a page domain or page URL names a port (SpliceTap page domains match
  every port) and when a static response has "serve without request" off
  (SpliceTap answers without sending the request) (GAP-18).
- Replace String (P6-7): a redirect with `redirect.mode: 'replace'` and
  `redirect.replace: { from, to, regex }` ("Redirect: Replace part of the
  URL" in the editor, with From, To and Regex fields) sends the request to
  its own URL with the first `from` replaced by `to`; a regex `from` gives
  `to` `$1`-`$9` and `$&`. Case-insensitive unless *Case sensitive* is
  ticked. A URL it would not change is left to later rules; a result that is
  not an http(s) URL passes through, and the log says why. In the page it
  covers fetch, XHR and EventSource (the relay works the URL out and hands
  the page `redirectTo`); with "all requests" Chrome rewrites scripts,
  styles, images and pages through `regexSubstitution`, for a rule whose URL
  pattern is `*` and whose regex `from` Chrome can run (no lookarounds or
  backreferences, ASCII, at most 6 groups), all refused at save time with
  the reason. Try a URL shows "Rewritten URL: …" and a "replace" check, the
  network observer counts a Replace only where it rewrites, and a regex
  `from` gets a ReDoS verdict like any other regex. The Requestly importer
  converts Replace rules into these instead of per-scheme regex redirects:
  an empty condition, or one `from` implies, becomes a plain Replace for all
  requests; a URL "contains"/"equals" that includes `from` becomes a regex
  `from` matching the condition; any other condition is kept, on fetch and
  XHR, with a warning. A scheme change and `$1` in a plain `to` are no longer
  skipped.

### Fixed
- `fetch` and `XMLHttpRequest` taken from a removed `about:blank` iframe never
  settled; such calls now go straight to the browser (RA-1).
- With any GraphQL or payload rule, every `fetch(request)` read the request's
  body first and a streaming upload waited for its stream to close; a body is
  now read only when such a rule's URL and method match, and `request.bodyUsed`
  is true once `fetch` returns (RA-2).
- `fetch()` passed on only the RequestInit members it knew, dropping newer ones
  such as `targetAddressSpace` and `privateToken` (RC-2), and could throw
  synchronously or reject with an internal message (RC-1). The browser's own
  `Request` constructor now reads the init once, every member it read is passed
  on, and refused arguments get Chrome's own rejection.
- An XHR sent before the rules arrived fired `loadstart` after `send()`
  returned, and an early `EventSource` carried own properties that bypassed
  `EventSource.prototype` (RA-3, partly: its events still have
  `isTrusted: false`).
- `EventSource` and the XHR accessors printed their source from `toString`
  (RA-5), and another frame's `toString` printed every wrapper's source (RA-6).
- Capture to mock: Save now switches the captured rule on. The rule stays off
  while it is open in the editor, the "Rule enabled" switch sits beside the
  name, and the saved message says when a rule was saved off (RD-1).
- Popup: in forced-colours mode the row actions take their own line instead of
  covering the rule's chips and URL (RD-3); a rule's name keeps priority over
  its chips (RD-4); a long name no longer makes the list scroll sideways (RD-5).
- Editor: a save error scrolls only the form, not the dialog (RD-6); the page
  behind the in-page editor no longer scrolls (RD-7); the dialog fits the
  viewport at 200% zoom with Save and Cancel visible (RD-8); header and
  query-parameter rules say that page loads need "Pages" ticked (RD-9); a bad
  regex gives one clean message without flags the user never typed (RD-10).
- Matching: a URL pattern with non-ASCII text (`*/wiki/São_Paulo`) matches the
  percent-encoded URL the page sends, in the page, on the network layer and in
  Try a URL; internationalised hosts match their punycode (RB-2). Try a URL no
  longer reports a match for a path-anchored regex on a rule Chrome applies,
  and such a regex is refused on header and query-parameter rules (RB-1).
- Performance: the catastrophic-regex check runs once in the background, not
  again in every frame; the first fetch in a frame with 50 regex rules took
  27 ms and now takes 4.7 ms (1.3 ms in an iframe) (RA-7).
- A JSON mock body is served with its keys in the order written (RD-2), kept as
  `response.bodyText`.
- Patch mode changes only the members a patch names: large integers, `1e400`,
  `-0`, formatting and key order survive (RC-11). `text/json` responses are
  patched (RC-10).
- XHR under a patch rule sends what the native `send()` would: a Document body
  is serialised (RC-3), a header set twice keeps both values (RC-4),
  non-standard methods keep their case (RC-5), and the real status text is kept
  (RC-9). The response is decoded with its charset, `overrideMimeType()` and
  `x-user-defined` (RC-6), and `progress` and `readystatechange` fire as
  Chrome fires them (RC-7).
- A patched or mocked XHR's `responseXML` reports the response URL (RC-8,
  partly: element URLs still resolve against the page). Patched and mocked XHRs
  have no enumerable state, and mocked `Response`s no own properties (RC-12).
  A mocked 204, 205, 304 or HEAD response has an empty body stream (RC-13).
- Test tooling: `waitForRulesInPage` finds the content script's world after a
  code response has run in the page, instead of taking the user-script world,
  which is a second isolated context with the same origin (TT-1).

### Changed
- Documentation corrected after the sixth pass: PARITY.md names version 0.1.0,
  describes code responses as user scripts that need "Allow User Scripts" and
  are not subject to the page's CSP, and says delay and mock reach fetch, XHR
  and EventSource (DOC-10 to DOC-12); REQUESTLY-ANALYSIS.md lists `userScripts`
  and the optional `webRequest` and marks the Requestly repository claim as
  unverified (DOC-14); README's reach table covers files a service worker
  answers from its cache (DOC-15, RB-3).
- `tests/e2e/parity-limits.e2e.test.js` pins the limits that will remain
  (mock and patch only on fetch, XHR and EventSource; delay not on scripts or
  images; no Insert Script; no Map Local or `file://`). PARITY.md lists the
  limits that are planned to be lifted under "Planned" instead (DOC-13).

## [0.1.0] - 2026-12-04

First versioned release for upload to the Chrome Web Store.

### Added
- Seven rule types — mock, block, delay, redirect, request body, headers and
  query parameters — with URL, method, header and GraphQL operation matching.
- Rule groups, rule history, importers and a DevTools panel.
- Settings → About and support: the version, "Copy diagnostics" (counts and
  switches only — no URLs, rule names, bodies, headers or captures) and a
  "Report a bug" link (REL-8).
- Reproducible release build: `dist/splicetap-v<version>-<shortsha>.zip` with a
  `.sha256` file, deflated entries and fixed timestamps.
- Continuous integration that runs validate, lint, unit tests, packaging and the
  install-from-ZIP test on Chrome 120 and current stable.
- A stored data version with an ordered migration hook; data written by a
  newer SpliceTap is neither applied nor changed (REL-9).

### Security
- Web pages can no longer read the rule set. Rules stay in the content
  script's isolated world, which answers one question per request; the page
  side gets only the rule that decides a request it made itself (SWS-1).
- The in-page rule editor is an extension page framed over the tab, so the
  page can neither find its text nor hear what is typed into it (SWS-2). It
  opens only with a one-shot, tab-bound session.
- Content scripts reach only the messages they send; they can no longer read
  disabled rules, change rules or open editor sessions (SWS-5).
- Code responses run through Chrome's User Scripts API instead of being
  compiled in the page; the page never holds the code. They need Chrome's
  "Allow User Scripts" switch for SpliceTap (Developer mode before Chrome
  138), and the popup says so (SWS-4).
- The page can no longer detect SpliceTap by its window flag, its wrappers'
  source text or rule names in response headers (SWS-6).
- Overlapping alternation under a quantifier is refused as a ReDoS risk, and
  the network observer does not run regex rules on very long URLs (SWS-7).
- The privacy policy covers every feature that stores or reads data (SWS-3).

### Fixed
- Request arguments are copied when `fetch()` or `send()` is called, so a page
  changing its init object, headers or body afterwards no longer changes what
  is sent; `setRequestHeader` after `send()` throws as in Chrome (BUG-1).
- A failed storage read no longer lets a save replace every stored rule; a
  failed start-up read leaves applied rules alone and retries (REL-6).
- The in-page editor's Versions and Restore work (BUG-2); Versions no longer
  lists on/off state and group as differences (BUG-10), and a version's time
  is when its content was saved (BUG-11).
- `fetch(Request, init)` through a mocked redirect keeps the init (BUG-3); an
  aborted fetch rejects with the signal's reason (BUG-6); an XHR aborted while
  held fires `loadstart` first (BUG-12).
- Importers: a switched-off group is no longer merged into a switched-on one
  (BUG-4); Charles keeps the query string (BUG-5) and handles ports 80 and 443
  (BUG-8); the ModHeader warning about overlapping rules is accurate (BUG-9).
- "Try a URL" and "Shadowed by" use Chrome's network-rule priority (BUG-7).
- The quota message is recognised in Chrome 158's wording (REL-14).
- The DevTools panel switches to its stacked layout on the log's own width,
  so with classic scrollbars the URL column no longer shrinks to about 80 px
  in a panel just over 560 px wide.
- Light theme: neutral chips (method, status, rule type) keep 4.5:1 contrast
  on a hovered row.
- One script per world per frame instead of five; a sandboxed frame without
  `allow-scripts` logs one blocked-script error instead of four (REL-13).

### Changed
- `./build.sh` and `npm run build` run the end-to-end install test before
  they report success.
- Requires Node.js 20.19 or later for development.
- New permission: `userScripts`, used only by code responses (off by default).
- The `x-splicetap-rule` header on a mocked response is an opaque hash of the
  rule's id instead of its name; the DevTools panel and the log still name
  the rule (SWS-6).
- Pages no longer load the rule editor (it opens in a frame on demand) or the
  URL matcher (the content script's relay matches); the script Chrome injects
  into each frame's page world is 211 KB instead of 281 KB (REL-7).
