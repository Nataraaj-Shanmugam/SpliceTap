# Privacy Policy — SpliceTap

SpliceTap is a local development tool. It does not collect, transmit, sell,
or share any data with the developer or any third party.

Last updated: 4 December 2026

## What SpliceTap stores, and where

Everything SpliceTap stores stays on your own device — in `chrome.storage`,
Chrome's built-in extension storage, plus one cached theme setting. Never a
remote server. SpliceTap holds the `unlimitedStorage` permission, which only
lifts Chrome's 10 MB limit on that storage; the popup's Data tab and the
options page show how much it uses.

- **Rules** (`chrome.storage.local`) — the mock/block/delay/redirect/headers/
  query-param/request-body rules you create: names, URL patterns, methods,
  response and request bodies/headers, the JavaScript of any code response,
  how many times each rule has matched, and the internal DNR
  rule id used to register `headers`/`queryparams` rules with
  `chrome.declarativeNetRequest`.
- **Groups and scenarios** (`chrome.storage.local`) — the names of your
  rule groups and scenarios, and which rules and groups each scenario
  switches on or off.
- **Settings** (`chrome.storage.local`) — theme, debug mode, chaos mode
  configuration, keyboard shortcut preferences, and the two opt-in switches:
  "Allow code responses" and "Show header, query-param and all-request rules
  in the log".
- **Stats** (`chrome.storage.local`) — a running count of intercepted
  requests and the last-reset timestamp, for the popup's stats display.
- **Interception log** (`chrome.storage.session`) — the last 200 intercepted
  requests' metadata (URL, method, rule name/type, response status) so the
  DevTools panel keeps history across service-worker restarts within a
  browser session. Session storage clears automatically when the browser
  closes. Response and request **bodies are never written to this log**, only
  metadata. Redaction is best effort: it removes the values of query and
  fragment parameters whose names suggest secrets (token, secret, session,
  signature, auth, key, password, code, jwt…) and token-like path segments
  before a URL is written to it.
- **Editor drafts** (`chrome.storage.session`) — while you are editing a rule,
  the unsaved form, so a page reload doesn't lose it: one per tab, at most 20,
  each up to 200 KB, dropped after 24 hours, when the tab closes, when you save
  or discard, and on Reset; gone when the browser closes.
- **Captures** (`chrome.storage.session`) — response bodies, and only when you
  explicitly switch on **Capture** in the popup's Data tab. This is the one
  feature that records a response body, and it exists so you can build a rule
  from a real payload instead of retyping it. While it is on, the toolbar icon
  shows a **REC** badge so it cannot run unnoticed. At most 25 responses are
  kept, each up to 100 KB, only for textual content types, and — like the
  interception log — they live in session storage and are gone when the browser
  closes. You can clear them at any time from the same panel. Capture is off
  until you turn it on, and nothing captured is ever sent anywhere.
- **Editor drafts** (`chrome.storage.session`) — if you close the rule editor
  with unsaved changes, the half-edited rule is kept so it can be restored:
  one draft per browser tab, each up to 200 KB, at most 20 drafts, and a draft
  expires after 24 hours. Session storage clears when the browser closes, and
  a draft is removed when you save or discard it.
- **Theme cache** (`localStorage` of the extension's own pages) — only the
  word `light` or `dark`, so the popup and options page open in the right
  theme without a flash. Never shared with the web pages you visit.

## Optional `webRequest` permission

SpliceTap can ask Chrome for the optional `webRequest` permission, only when
you switch on **Show header, query-param and all-request rules in the log** in the popup's settings.
It is not granted at install and you can switch it off (which releases the
permission) at any time. The observer only reads: it never blocks, delays or
changes a request. It matches each request against your header, query-param
and block/redirect rules so the DevTools panel and popup can show that a rule
applied. What it stores is the same metadata as the interception log above
(URL with sensitive parameters redacted, method, rule name and type, status),
in session storage. It stores no headers, cookies or bodies.

None of the above ever leaves your device. SpliceTap has no backend, no
analytics SDK, and no telemetry — a repo-wide search confirms the only
network requests the extension code itself ever issues are the pass-through
`fetch()` calls the interceptor makes on your behalf when a rule is in
"patch" mode (to fetch the real response it then modifies) — never a request
initiated independently by the extension to any SpliceTap-controlled server,
because none exists.

## Code responses

Code responses (opt-in) run JavaScript you write through Chrome's User Scripts
API; Chrome asks you to turn on 'Allow User Scripts' for SpliceTap. The code is
stored locally, never fetched from or sent anywhere.

## HAR export

The DevTools panel can export the interception log as a HAR file. That file
can include response bodies from any Capture you have recorded, and it is
written only to a file you choose to save on your own device. Bodies in an
exported file are not redacted, so treat it like any other recording of your
traffic before you share it. Nothing is uploaded.

## What SpliceTap can see

To do its job, SpliceTap's content scripts run on every page you visit
(`<all_urls>` host permission) and can observe `fetch`/`XMLHttpRequest`
traffic on those pages in order to match it against your rules. This access
is used only to apply your rules and log the metadata described above — it
is never transmitted anywhere.

If you switch on **"Show header, query-param and all-request rules in the
log"**, Chrome asks you to grant the optional `webRequest` permission. While
it is granted, SpliceTap's service worker sees the URL, method and type of
the requests your browser makes, compares them with your network-layer rules,
and logs only the ones that match — with the same URL redaction as the rest of
the log. It never sees request or response bodies through this permission,
and switching the setting off gives the permission back.

If you switch on **"Allow code responses"** (and Chrome's **Allow User
Scripts** for SpliceTap), the JavaScript you write into a mock rule runs as a
user script on the pages you test, with access to their DOM. The page cannot
read the code. It runs only when your rule matches a request, and only on your
device.

## Rule import and export

Export (popup → Data → Export) writes a JSON file of your rules (and groups and scenarios, if you have any) to your own downloads folder. It contains your rules' bodies, headers
and any code responses in clear text.

Import (popup → Data → Import) takes JSON you paste into the extension. The
popup has no file picker, because a Chrome popup closes as soon as an
operating-system dialog takes focus; **Import from a file** opens the options
page, where you choose or drop a file. The file is read by the page itself and
never leaves your device.

Import can also convert rule exports from Requestly, ModHeader, Charles and
Resource Override, and turn a HAR file into mocks. A HAR can hold cookies and
authorization headers: SpliceTap copies only each response's status,
`Content-Type` and body into a rule, never a request or response header
otherwise, and redacts tokens in the URLs it keeps. Both operations are
entirely local. Imported data is validated and applied on your own device, and
neither export nor import uploads anything anywhere.

**Export HAR** (DevTools → SpliceTap panel) writes the interception log to a
`.har` file in your downloads folder, adding the response body from Capture
where one matches. URLs in it are redacted as in the log; **captured bodies
are not** — treat the file like the responses it contains before sharing it.

## Deleting your data

All SpliceTap data lives on your device, so you control it completely:

- Delete individual rules from the popup's **Rules** tab.
- Clear the interception log with **Clear** in the SpliceTap DevTools panel,
  and captured responses from the popup's **Data** tab.
- Use **Reset** in the popup's **Data** tab to delete everything at once:
  rules, groups, scenarios, settings, stats, the interception log, captured responses,
  editor drafts, rule edit history and the theme cache. Reset also switches
  Capture off.
- Uninstalling the extension removes everything Chrome has stored for it.

## Questions

Open an issue at
[github.com/Nataraaj-Shanmugam/SpliceTap/issues](https://github.com/Nataraaj-Shanmugam/SpliceTap/issues),
or email nataraajshanmugam08@gmail.com if it concerns your own data.
