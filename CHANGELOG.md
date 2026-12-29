# Changelog

All notable changes to SpliceTap are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- **Side panel**: every call the page makes, live, with its answer. One press
  gives the page the same answer from now on; the ⋯ menu breaks, slows, changes,
  pauses or repeats a call. A browser without a side panel opens the same page in
  a tab. The rule editor is in it too.
- **Why was this not changed?** names the closest rules, the one condition each
  missed, and changes it for you. A rule can list the calls it nearly matched.
- **Just for now**: any change made from the list ends with the tab, the reload,
  the next use or a time, and shows with Undo and Keep. A rule can have an end.
- **Record and play back** a visit; compare two recordings; compare your mocks
  with the real server (off unless you press it, reads only).
- **Scenarios** (which rules are on, and which answer each gives), for the browser
  or one tab; several named answers in one rule, by hand or in order; a stateful
  answer over several calls.
- **Environments**: `{{env.host}}` in a rule, a value for each, chosen by hand, by
  the scenario or by the site.
- **Edits to a real answer**: set, remove, copy an item 500 times, empty the
  lists, find and replace; and answers with values from the request, dates and a
  repeat for paging.
- **Break it**: ready faults (500, 401, offline, cut off, wrong shape, trickling
  and more), and a **shaky network** for a tab, a site or a pattern that can be
  repeated exactly. It leaves alone what your rules answered, unless you say so.
- **The rule form** has line numbers, find, Format, a live preview, and takes a
  file dropped on it. It says which scenarios use a rule, can keep an answer for
  one of them only, and warns when the rule was changed somewhere else meanwhile.
- **Live connections**: WebSocket messages seen, changed, delayed, refused or
  played from a script, on the sites you pick. Streams that arrive in pieces.
- **Files as answers**, up to 25 MB.
- **Watches**: "exactly one POST", "never with a card number", "within 2 s".
- **Check this page**: loads it again with each call failed, slow and empty, and
  shows a picture of each. **Report a bug**: one HTML file, private data masked.
- **Your own server on a live site**, without changing the site's policy or CORS.
- **Bring in** OpenAPI and Swagger, Postman, HAR and cURL; **send out** as
  Playwright, Cypress, MSW and HAR; a test helper for Playwright in
  `tools/runner/` (not published).
- **Packs** for a team, with versions and "mine, theirs or both"; a linked file
  for Git; `docs/format/` describes the file.
- **A tag on the page** and one line everywhere that says how much of it is real.
- **The manager**: search, folders, bulk changes with one Undo, backups, storage,
  a setup check, help and a practice page. DevTools has the same calls.
- **Reload without SpliceTap** and a **Never** list.

### Changed
- What you bring in is off, in a folder of its own, with one Undo; code and new
  addresses in it wait for approval. "Replace all my rules" on import is gone:
  delete the rules first, or bring in a backup.
- Chaos mode is now Shaky network on every site. If it was on, it stays on and
  does what it did; the popup asks once whether to keep it to one site. The
  toolbar says SHAKY where it said CHAOS.
- Export and import moved from the popup to the manager.
- New permissions: `alarms`, `sidePanel`, `scripting`, `unlimitedStorage`. None of
  them shows a new warning in Chrome.
- PERMISSIONS.md, PRIVACY.md and the hosted policy say what SpliceTap contacts
  now that a site can be linked to your own server.

### Removed
- The editor over the page. Its frame could be found by the page, and a page's own
  key handlers could reach it.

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
- The "today" count in the popup and the DevTools panel showed an old day's
  number until a rule answered another request, and restarted 24 hours after the
  last restart. It now restarts at midnight, and is checked each time it is
  read.
- Picking a second template in the editor kept the fields of the first that it
  did not name: "CORS Unblock" then "Custom User-Agent" also added the CORS
  headers, and "GraphQL Mock" then "Patch Response" never applied. A template
  now replaces the one before it.
- The DevTools panel offered "Disable rule" for a rule that had been switched
  off in the popup or an editor. The button now follows the rule's own switch.
- The Data tab always showed "0 captured" with a Clear button, and deleting an
  empty group offered to "Also delete its 0 rules". Both now hide when there is
  nothing to clear or delete.
- Messages about a group with one rule read "its 1 rule are paused", "apply
  again" and "stay, ungrouped". They now agree with the count.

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
