# Privacy Policy — SpliceTap

SpliceTap is a local development tool. It does not collect or sell any data, and
sends none to the developer or to anyone you did not choose.

Last updated: with version 0.2.0 (draft, not published)

## What SpliceTap stores, and where

Everything SpliceTap stores stays on your own device — in Chrome's own storage
for the extension (`chrome.storage` and IndexedDB), plus one cached theme
setting. Never a remote server. The manager's **Storage and backups** page says
how much there is of each, and deletes it:

- **Rules** (`chrome.storage.local`) — the mock/block/delay/redirect/headers/
  query-param/request-body rules you create: names, URL patterns, methods,
  response and request bodies/headers, the JavaScript of any code response,
  how many times each rule has matched, and the internal DNR
  rule id used to register `headers`/`queryparams` rules with
  `chrome.declarativeNetRequest`.
- **Settings** (`chrome.storage.local`) — theme, debug mode, shaky network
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
  explicitly switch on **Capture** in the popup's Data tab, so you can build a
  rule from a real payload instead of retyping it. While it is on, the toolbar icon
  shows a **REC** badge so it cannot run unnoticed. At most 25 responses are
  kept, each up to 100 KB, only for textual content types, and — like the
  interception log — they live in session storage and are gone when the browser
  closes. You can clear them at any time from the same panel. Capture is off
  until you turn it on, and nothing captured is ever sent anywhere.
- **Scenarios, environments, packs, watches and your own templates**
  (`chrome.storage.local`) — what you typed or brought in. A value you mark as
  secret is left out of every file, unless you tick it for that file.
- **Recordings** (IndexedDB) — only between **Record** and **Stop**, while a badge
  shows: the calls of that tab with their answers, up to 50 MB. Private data is
  masked if you leave that ticked. One you do not name is deleted when Chrome
  closes; a named one stays until you delete it.
- **Files** (IndexedDB) — a file or a large answer that one of your rules,
  recordings or backups uses.
- **Page checks** (IndexedDB) — pictures of the page you checked, the calls it
  made and your marks. The last 5 runs of each check are kept.
- **Backups** (`chrome.storage.local`) — one a day when something changed, the
  last 10, of rules, scenarios, environments and packs.
- **What this tab does** (`chrome.storage.session`) — a change made just for now,
  a paused rule, the scenario of a tab. Gone when Chrome closes.
- **On the site itself** — for "Reload without SpliceTap", the Never list and a
  page check, one small mark in that site's own storage (`__splicetap_off__`),
  read before anything else runs. The site can see it.

Not stored at all: the list of calls in the side panel and in DevTools, paused
calls, and **Keep the last 50 calls ready** for a site. They are in the memory of
the page, at most 10 MB, and go when it does.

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

None of the above leaves your device by itself. SpliceTap has no backend, no
analytics and no telemetry.

## Network requests

SpliceTap makes requests only to your own API and to addresses you gave it:

- a rule that changes the real answer fetches it from your API first;
- **Send again**, **Send twice**, and **Also ask the real server** (which compares
  your mocks with the real answers; off unless you press it, reads only) repeat a
  call of the page, from the page;
- a **page check** loads the page you are on again, in a window of its own, with
  your session. From the second load on its calls are answered from the first, and
  writes are refused;
- if you link a site to your own server, SpliceTap's background worker sends that
  site's matching calls to the address you mapped, with their bodies and headers,
  including any sign-in token. Cookies are not sent. It contacts no other address
  for this, and stops when you switch the link off.

## Code responses

Code responses (opt-in) run JavaScript you write through Chrome's User Scripts
API; Chrome asks you to turn on 'Allow User Scripts' for SpliceTap. The code is
stored locally, never fetched from or sent anywhere.

## Files that leave

A bug report, a HAR file, a pack, a recording and the generated test code are
written only to a file you choose to save. Before that, a screen shows what in it
looks private (sign-in headers, tokens, card numbers, emails, phone numbers, and
names of your own that you add) and masks it. You decide what stays. This is best
effort: read the file before you send it. A bug report also holds a picture of
the page, where you can cover parts. Nothing is uploaded.

## What SpliceTap can see

To do its job, SpliceTap's content scripts run on every page you visit
(`<all_urls>` host permission) and can observe `fetch`/`XMLHttpRequest`
traffic on those pages in order to match it against your rules. While the side
panel, DevTools or a recording looks at a tab, the calls of that tab are also
kept in its memory with their bodies, and so are the page's errors. On sites
where you switch **Live connections** on, that includes WebSocket messages. This
access is used only for what is described here.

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

## Bringing in and sending out

**Send out** (the manager) writes a file with the rules, scenarios, environments
and files you pick to your own downloads folder: bodies, headers and any code in
clear text, after the screen above. A linked pack is written to the one file you
picked, when you press Save.

**Bring in** reads a file or text you give it: SpliceTap files, HAR, cURL,
OpenAPI, Postman, Requestly, ModHeader, Resource Override and Charles. It is read
on your own device. What comes in is off, and any code or address in it waits for
your approval. Neither uploads anything.

## Deleting your data

All SpliceTap data lives on your device, so you control it completely:

- Delete individual rules from the popup's **Rules** tab.
- Clear the interception log with **Clear** in the SpliceTap DevTools panel,
  and captured responses from the popup's **Data** tab.
- Delete one kind (recordings, checks, files, backups) on the manager's
  **Storage and backups** page.
- Use **Reset** in the popup's **Data** tab to delete everything at once:
  rules, groups, scenarios, environments, packs, watches, recordings, files,
  checks, backups, settings, stats, the interception log, captured responses,
  editor drafts, rule edit history and the theme cache. Reset also switches
  Capture off.
- Uninstalling the extension removes everything Chrome has stored for it.

## Questions

Open an issue at
[github.com/Nataraaj-Shanmugam/SpliceTap/issues](https://github.com/Nataraaj-Shanmugam/SpliceTap/issues),
or email nataraajshanmugam08@gmail.com if it concerns your own data.
