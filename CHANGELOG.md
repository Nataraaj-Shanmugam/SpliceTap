# Changelog

All notable changes to SpliceTap are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed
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
