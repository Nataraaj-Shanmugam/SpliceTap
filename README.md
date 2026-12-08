<div align="center">

<img src="assets/icons/icon-128.png" width="88" height="88" alt="">

# SpliceTap

**Mock, block, delay, redirect and rewrite any API call — right in your browser.**

No proxy. No backend changes. No build step.

[![Version](https://img.shields.io/badge/version-0.1.0-1e63f5?style=flat-square)](#installation)
[![Manifest V3](https://img.shields.io/badge/Manifest-V3-0bbcd4?style=flat-square)](https://developer.chrome.com/docs/extensions/mv3/intro/)
[![Tests](https://img.shields.io/badge/tests-2261%20unit%20%C2%B7%20796%20headless-22c55e?style=flat-square)](#contributing)
[![License](https://img.shields.io/badge/license-MIT-64748b?style=flat-square)](LICENSE)

[Website](https://nataraaj-shanmugam.github.io/SpliceTap/)&nbsp;·&nbsp;[Privacy Policy](https://nataraaj-shanmugam.github.io/SpliceTap/privacy.html)&nbsp;·&nbsp;[Report a bug](https://github.com/Nataraaj-Shanmugam/SpliceTap/issues)

</div>

---

SpliceTap intercepts your app's HTTP traffic in the browser and answers it however you
need — a canned response, a surgical edit to the real one, a failure, a delay, or a
redirect to localhost. Useful when the endpoint isn't built yet, the error path won't
reproduce, or the network is too fast to catch a loading state.

## Features

- **Seven rule types**: Mock, Block, Delay, Redirect, Modify Headers, Query Params, and Modify Request Body
- **Static, patch & code mocking**: Return a full synthetic response, fetch the real one and surgically patch a few fields (RFC 7386 JSON Merge Patch), or compute the response with your own JavaScript (opt-in)
- **Redirect and block everywhere**: Rules can also reach scripts, styles, images and pages, not only fetch/XHR
- **GraphQL-aware matching**: Target a single `operationName` on a shared `/graphql` endpoint
- **Pattern Matching**: Wildcard, regex, and substring URL matching, plus optional header and GraphQL conditions
- **Dynamic placeholders**: Inject timestamps, GUIDs, random data, and request details into responses
- **Live DevTools panel**: A "SpliceTap" panel that logs every intercepted request, with HAR export
- **Dark/Light Theme**: Automatic theme detection or manual selection
- **Scenarios**: Save which rules and groups are on as a named scenario ("Staging", "Offline") and switch between them in one step
- **Import/Export**: Backup and share your rules; v1 rule files migrate automatically
- **Keyboard Shortcuts & Context Menu**: Fast rule creation from anywhere

Coming from Requestly? [PARITY.md](PARITY.md) compares the two feature by
feature — what SpliceTap matches, where it goes further, and what it does not
do yet — with every claim backed by a headless test.

## Quick Start

### Installation

#### For Development:
1. Clone this repository
2. Open Chrome and navigate to `chrome://extensions/`
3. Enable "Developer mode" in the top right
4. Click "Load unpacked" and select the extension directory
5. The SpliceTap icon should appear in your toolbar

#### For Production:
- Install from Chrome Web Store (coming soon)

### Basic Usage

1. **Create Your First Rule**:
   - Click the SpliceTap icon in your toolbar and click "New Rule", or right-click on any page and choose the SpliceTap context-menu entry — both open the in-page rule editor overlay with the current host prefilled, falling back to the full options page only where the overlay can't run (e.g. `chrome://` pages, the Web Store)
   - Pick a **Rule Type**, configure the matching and behavior fields
   - Save — the rule takes effect immediately on matching requests

2. **Rule Configuration** (fields shared by all types):
   - **Name**: Descriptive name for your rule
   - **Enabled**: Toggle the rule on/off
   - **Method**: HTTP method (GET, POST, etc.) or `*` for any method
   - **URL Pattern**: Wildcard like `*/api/users/*`, regex `/api/users/\d+/`, or a plain substring

3. **Testing Rules**:
   - Use **Check syntax** on a rule to validate its structure (Valid / Invalid).
   - Rule rows show "N hits" or "No hits yet".
   - Each rule card's check glyph reads "Valid (syntax check only)", "Invalid"
     with the reason, or "Not checked". Valid means well-formed, not that the
     rule has matched anything — the hit count is that evidence.

## Rule Types

Every rule has a `type`. Legacy rules exported without a `type` field are automatically migrated to `mock` on load.

### `mock` — Return a synthetic or patched response
Two response **modes**:
- **`static`** (default): Return a fully synthetic response you define — `statusCode`, `statusText`, `headers`, `body`, optional `delay`. Placeholders in the body are expanded at request time. A JSON body is served with its keys in the order you wrote them (or as captured): the rule keeps the text as `response.bodyText` beside the parsed `body`, because `chrome.storage` sorts object keys. That stores such a body twice.
- **`patch`**: Let the **real** request go to the network, then apply an RFC 7386 **JSON Merge Patch** to the response body. Objects merge recursively, `null` deletes a key, and arrays/scalars replace the existing value. The patch is applied to the text: members it does not name keep their exact bytes, so large integers (`12345678901234567890`), `-0`, number formatting, key order and whitespace come through unchanged. A JSON response is one whose type is `application/json`, `text/json` or any `+json` type. A patch is skipped (the real response passes through, and the log notes why) when the response is not JSON, or its root is not an object. An empty patch `{}` changes nothing. Patch mode keeps the original status code unless `response.patchStatus` (200–599) sets another — the real body, patched, with the status you choose.

Mock rules also support two optional matching conditions:
- **`match.graphql.operationName`** — matches `operationName` for POST bodies, batched (array) bodies, GET requests with `?operationName=`, and names declared in the `query`. This is the key to mocking a single query/mutation on a shared single-endpoint GraphQL API. (Method: POST, GET or Any (`*`).)
- **`match.headers`** — an object of `{ 'header-name': 'value-substring' }`; **all** entries must match. Names are compared case-insensitively; values by substring.

All successful mock/patch responses carry `x-splicetap: true` and `x-splicetap-rule: <8 hex digits>` headers so you can confirm interception in the console/Network response headers. `x-splicetap-rule` is an opaque hash of the rule's id: it tells two rules apart, but the page cannot read your rule names from it. The DevTools panel and the popup's log name the rule that answered.

### `block` — Fail the request
`fetch` rejects with a `TypeError('Failed to fetch')`; XHR fires an `error` event with `status: 0`. Useful for testing error and offline states.

With **"Also apply to scripts, images, styles and pages"** ticked (`appliesTo: 'all'`, the default for new block and redirect rules), every other resource type — documents, frames, scripts, stylesheets, images, fonts, media, websockets — is blocked by Chrome's network layer too. fetch and XHR are still handled in the page, so they are never handled twice. Unticked (`appliesTo: 'page'`, and what older rules have) means fetch/XHR only.

### `delay` — Slow a request down, then let it through
Waits `delayMs` milliseconds, then passes the request through to the real network unchanged. Useful for testing spinners and latency handling.

### `redirect` — Send the request somewhere else
Rewrites the request URL to `redirect.destination` before it hits the network. With a `/regex/` pattern, the destination replaces the whole URL and `$1`–`$9` come from the match. For example, the *Redirect to localhost* template's pattern `/^https?:\/\/[^/]+\/(api\/.*)/` sends `…/api/…` on any host to `http://localhost:3000/$1`. `$n` is refused with a wildcard pattern, because wildcards don't capture.

With "Also apply to scripts, images, styles and pages" ticked (`appliesTo: 'all'`), the same redirect also reaches scripts, stylesheets, images and page navigations — point a production bundle at your local build. The destination must then be a full `https://` (or `http://`) URL. Chrome's network layer performs those redirects, with the same whole-URL `$1`–`$9` substitution as the page.

**Replace part of the URL** (`redirect.mode: 'replace'`, *Redirect: Replace part of the URL* in the editor) sends the request to its own URL with the **first** occurrence of `redirect.replace.from` replaced by `redirect.replace.to` — `staging.example.com` → `localhost:3000`, `/v1/` → `/v2/`. It takes no destination.
- `from` is found case-insensitively, unless *Case sensitive* (`match.caseSensitive`) is ticked, in the URL as the browser sends it (percent-encoded; plain text such as `café` is encoded for you). `to` may be empty, to remove what `from` finds.
- With *Regex* (`replace.regex: true`), `from` is a regular expression, written without slashes, and `to` may use `$1`–`$9` (its groups) and `$&` (the whole match); a reference to a group it does not have, and any other `$`, stay as written.
- A URL that does not contain `from`, or that replacing leaves as it is, is not handled by the rule, so a later rule can still match it. A result that is not a valid `http(s)` URL is not used: the request goes on unchanged, and the log entry says why ("Replace skipped — the result … is not a valid http(s) URL").
- In the page it covers fetch, XHR and `EventSource`. With "all requests" ticked, Chrome's network layer rewrites scripts, stylesheets, images and pages too, through a `regexSubstitution`: the URL pattern must then be `*` (Chrome takes one regular expression, the one that finds `from`; to limit the rule, put more of the URL into `from`, such as `^(https://cdn\.example\.com/.*?)v1` with `to` `$1v2`), and a regex `from` must be one Chrome can run (no lookarounds or backreferences, plain ASCII, at most 6 groups).
- *Try a URL* shows the rewritten URL ("Rewritten URL: …"), or why there is none.

### `headers` — Add/remove request or response headers
Handled by `chrome.declarativeNetRequest` (see Architecture). `headersMod.request` and `headersMod.response` are each arrays of `{ op: 'set' | 'remove', name, value }`; response headers also take `op: 'append'` (Chrome 120 cannot append request headers). By default header rules reach fetch/XHR; `match.resourceTypes` extends them to page navigations, scripts, images and other resources. Common use: a "CORS Unblock" preset that sets `Access-Control-Allow-Origin: *` on responses, or overriding `User-Agent` on requests.

### `queryparams` — Add or remove URL query parameters
Also handled by declarativeNetRequest. `queryParams.add` is an array of `{ key, value }`; `queryParams.remove` is an array of keys to strip; `queryParams.removeAll: true` clears the whole query string (before any `add`).

### `requestBody` — Modify the request body
Rewrites the body of a fetch or XHR request before it is sent (methods other than GET and HEAD). `requestBody.mode` is:
- **`static`**: `requestBody.body` replaces the body. Objects and arrays are sent as JSON (and `Content-Type: application/json` is added when the request had none); text goes through the same placeholders as mock bodies.
- **`patch`**: `requestBody.patch` is a JSON Merge Patch applied to a JSON request body. A body that is not a JSON object (FormData, a Blob, plain text, an array) is sent unchanged, and the log says why.

The first enabled matching request-body rule applies; then the usual first match over mock/block/delay/redirect runs on the **modified** request, so a mock keyed on `match.graphql` sees the new body, and a redirect sends it.

### Code responses (mock `response.mode: 'code'`)
`response.code` is the body of an async function that receives `request` — `{ url, method, headers, body, json }` — and returns either a body or `{ status, headers, body }`; `await` works. It runs in strict mode as a **user script** (Chrome's User Scripts API, in Chrome's isolated user-script world on the page you are testing — never compiled inside the page, so a page's Content-Security-Policy does not stop it), and it is **off until you switch on "Allow code responses" in Settings**. Chrome also requires **Allow User Scripts** to be on for SpliceTap (chrome://extensions → SpliceTap → Details; Developer mode before Chrome 138); the popup says so while it is off. Pages already open get it at once from Chrome 135; on older versions, reload them. While either is off, when the code throws or does not parse, or when it changed after the page loaded (reload the page), the request goes to the real network and the log says why. The code's return value reaches the page as a structured clone, so return data (strings, numbers, plain objects and arrays, or a `Headers` object as `headers`) rather than functions. A run that has not answered within 30 seconds passes through.

**Code on the real response** (`response.codeInput: 'response'`; in the editor, *Code receives: the request and the real response*). The request goes to the network first, as patch mode sends it: fetch with the page's own arguments, XHR re-issued through `fetch` with what `send()` would have sent. The code is then the body of an async function of `request` and `response` — `{ url, status, statusText, headers, body, json }`: lower-case header names, the body as text, decoded as the page's API decodes it (UTF-8 for fetch; for XHR, the byte order mark, `overrideMimeType()`, the response's charset and an XML declaration), and `json` the body parsed, or `undefined` when it is not JSON. What it returns:
- a bare value (a string, object, array, number or `null`) is the new body, served with the real status and the real headers, less `Content-Length`, `Content-Encoding`, `Content-MD5` and `Digest`, which described the real bytes;
- an object whose only keys are `status`, `headers` and `body` changes just those: `return { status: 503 }` serves the real body and headers with a 503; `headers`, when given, replaces the whole header set; to serve such an object as the body itself, return `{ body: theObject }`;
- `undefined` leaves the real response as it is.

The real response passes through unchanged, and the log says why, when its body is not text (judged by `Content-Type`: JSON, `text/*`, XML, JavaScript, form-urlencoded or GraphQL; a response with no body, such as a 204, counts as text, and one with no `Content-Type` does not), when it is a server-sent event stream (`text/event-stream`, which does not end: it reaches the page at once, unread), when it is larger than 1 MiB (decoded bytes), when it has not ended 30 seconds after its headers, when it is opaque (a `no-cors` request), when it cannot be read, and whenever a request-only code response would pass through (code responses or user scripts off, code that throws, does not parse, changed after the page loaded, or does not answer within 30 seconds). Either way the request is sent once. The `x-splicetap` markers and the rule's delay apply as in the other modes, and the log entry says "Code (real response)". A streamed response is read to its end before the code runs (see Known Limitations). An `EventSource` connects natively at once, with the note "Code (real response) skipped — an EventSource stream does not end": an event stream has no end to wait for. The default, `codeInput` absent or `'request'`, is the code response described above: nothing is sent. *Try a URL* checks matching only; it sends nothing, so it has no real response.

### Validation
- Status codes must be 200–599, because 1xx are interim responses.
- Header names and values must not contain characters above U+00FF.
- `/regex/flags` is refused (matching is already case-insensitive; tick *Case sensitive* instead).
- `match.urlKey` is `url`, `host` or `path`; `match.urlOperator` is `auto`, `equals`, `contains`, `wildcard` or `regex`; `match.caseSensitive` is `true` or `false`. A host pattern cannot contain `/`, `?`, `#`, `@` or a port, and a path pattern cannot contain `?` or `#`: neither could ever match. On header, query-parameter and all-request rules a host or path cannot be matched with a regular expression, and a path Equals or Wildcard must start with `/` (Chrome matches full URLs).
- A `/regex/` that spells non-ASCII text, or is anchored at the path (`^/`), is refused on header and query-parameter rules; an all-request rule saves it with a warning (see Matching).
- `response.bodyText`, when present, must be valid JSON equal to `body` (keys in any order), beside an object or array body.
- Bodies and patches can be nested at most 64 levels.
- `Access-Control-Allow-Credentials: true` needs a URL pattern that names a host.
- `appliesTo` is only for block and redirect rules. A rule that applies to all requests cannot use header or GraphQL conditions (only fetch/XHR can be checked against them), and its wildcard pattern must be plain ASCII.
- A request-body rule cannot use method GET or HEAD.
- `redirect.mode` is `url` (the default) or `replace`. A Replace rule has `redirect.replace` and no `destination`: `from` is 1–500 characters (a valid regular expression, without catastrophic backtracking, with `regex: true`), `to` is text of up to 2000 characters without line breaks, `regex` is `true` or `false`. For all requests, the URL pattern must be `*` and a regex `from` must suit Chrome (no lookarounds or backreferences, plain ASCII, at most 6 groups); Chrome is also asked whether it accepts the regular expression the rule compiles to.
- A code response is 1–20,000 characters, and only on mock rules. `response.codeInput` is `'request'` or `'response'`, and only on a code response.
- `pageDomains`: 1–20 lowercase hostnames, without scheme, path, port or wildcard. `resourceTypes`: no duplicates, and only on all-request block/redirect and header/query rules. `payload` and `callFilter`: only on rules handled in the page, not on all-request, header or query rules. `patchStatus`: 200–599, patch mode only. Header `append`: response side only.

## Matching & Precedence

- **Which URL is matched**: Rules match the request's absolute URL, with the URL as the page wrote it as a fallback. A host or full-URL pattern also matches relative calls such as `fetch('/api/users')`.
- **URL pattern semantics** (case-insensitive unless *Case sensitive* is ticked):
  - Contains `*` → wildcard, anchored full-match (`*` alone matches everything)
  - Wrapped in `/.../` → treated as a regular expression
  - Otherwise → substring match
- **Match URL, Host or Path, with an operator.** Beside the URL pattern, the editor's *Match* select (`match.urlKey`) chooses what the pattern is compared with, and the operator select (`match.urlOperator`) how:
  - *URL* (`url`, the default): the whole URL, query string included.
  - *Host* (`host`): the host name only, without the port or user info (`api.example.com` for `https://api.example.com:8443/x`); an internationalised host in punycode, however you type it.
  - *Path* (`path`): from the first `/` after the host up to the query string, without it (`/v1/users` for `https://a.test/v1/users?page=2`); `/` for a URL with no path.
  - *Auto* (`auto`, the default) reads the pattern's kind from its syntax, as above. *Equals*, *Contains*, *Wildcard* and *Regex* take the pattern literally: `*` is an ordinary character for Equals and Contains, a Wildcard without `*` is an exact match, and a Regex is written without slashes around it (`^/v\d+/`). Equals on the URL compares whole URLs, in the canonical form below.
  - *Case sensitive* (`match.caseSensitive: true`) makes every operator compare case-sensitively, Auto included. The hex digits of a percent escape never count (`%c3` is `%C3`), and a host has no case.
  - A same-site call the page writes as a relative URL (`fetch('/api/users?page=2')`) is also tried as written, for URL and Path conditions: `/api/users` Path Equals and `/api/users?page=2` URL Equals both match it.
  - On header, query-parameter and all-request rules the condition is compiled for Chrome: Equals, Contains and Wildcard on the URL become a `urlFilter` or an anchored `regexFilter`; on the host or path, an anchored `regexFilter` that looks only at that part (Host Equals also narrows with `requestDomains`, but the regex keeps out subdomains); *Case sensitive* becomes `isUrlFilterCaseSensitive`. Chrome runs a regular expression on the whole URL only, so a Host or Path *Regex* is refused there, with the reason (use *Regex* on the URL instead).
  - With *Regex* on the URL, host or path, a redirect destination takes `$1`–`$9` from it, as from a `/regex/` pattern.
- **Header and query-param rules** use the same anchored wildcard semantics as other rules: `*/echo` does not match `/echo/sub` or `/echo?x=1`.
- **Non-ASCII URLs**: patterns and URLs are compared the way the browser sends them. Non-ASCII text is percent-encoded as UTF-8, and percent escapes compare case-insensitively, so `*/wiki/São_Paulo` matches the request for `/wiki/S%C3%A3o_Paulo`. ASCII letters still match in any case, but non-ASCII letters do not (`ã` is not `Ã`). An internationalised host is converted to punycode only where the pattern shows it is a host: after a scheme (`https://münchen.de/*`, `*://münchen.de/*`) or a leading `//`; otherwise write it in punycode (`*xn--mnchen-3ya.de/*`).
- **Regexes see the encoded URL**: write `/S%C3%A3o/`, not `/São/`. A regex that spells non-ASCII text is refused on header, query-parameter and all-request rules (Chrome refuses it), and the editor warns before saving one on any other rule.
- **Regexes anchored at the path** (`/^\/api\//`) only work for rules handled in the page, where the URL the page wrote is also tried. Chrome's network layer sees only absolute URLs, so such a regex is refused on header and query-parameter rules, and the editor warns on an all-request rule; Try a URL says why. Anchor at the scheme instead (`/^https?:\/\/[^/]+\/api\//`).
- **Method** `*` matches any method.
- **Optional conditions** narrow a rule further:
  - `match.pageDomains` — only when the request is made by a page (or frame) on one of these domains; a domain covers its subdomains. For network-layer rules this is Chrome's *initiator*, so a navigation typed in the address bar has none and never matches.
  - `match.resourceTypes` — on all-request block/redirect and on header/query rules: which kinds of request (fetch/XHR, document, subdocument, script, stylesheet, image, font, media, websocket, ping, other).
  - `match.payload` — `{ path, operator: 'equals' | 'contains', value }` against the JSON request body (in-page rules only).
  - `match.callFilter` — `{ mode: 'first' | 'after' | 'every', n }`: apply only to the first n matching calls, only after the first n, or to every nth. Counted per rule per page load (reset on reload or any rule change); a call that doesn't qualify falls through to later rules — "fail once, then succeed" is a 500 mock with `first: 1`. In-page rules only.
- **Try a URL** in the editor checks a URL against the rule you are editing, condition by condition, and warns when an earlier rule would take precedence. The URL check names the part and the operator (`The host "api.example.com" equals "api.example.com".`, `The path "/V1/x" does not contain "/v1/" (case-sensitive).`); DevTools' *Why not matched?* uses the same checks.
- **What they reach**: `mock`, `delay` and request-body rules act on requests the page makes with `fetch`, `XMLHttpRequest` (and, for mock and delay, `EventSource`). `block` and `redirect` do the same, and with "Also apply to scripts, images, styles and pages" ticked (the default for new rules) Chrome's network layer also blocks or redirects scripts, stylesheets, images, fonts, media, frames and page navigations. Unticked, or on older rules, they stop at fetch/XHR. See the reach table under Known Limitations.
- **Precedence**: For interceptor-handled types (`mock`, `block`, `delay`, `redirect`), enabled rules are evaluated in array order and the **first** rule whose URL + method + headers + GraphQL conditions all match wins — only that rule is applied.
- `headers` / `queryparams` rules are applied independently by the browser's network layer via declarativeNetRequest and are not part of this first-match ordering.

## URL Pattern Examples

```
# Wildcard patterns (anchored full match)
*/api/users/*          # Matches any URL containing /api/users/
*/api/*/profile        # Matches /api/v1/profile, /api/v2/profile, etc.

# Substring match
api.example.com/users  # Matches any URL containing this substring

# Regex patterns (wrapped in forward slashes)
/api/users/\d+/        # Matches /api/users/123/, /api/users/456/, etc.
/api/(users|accounts)/ # Matches /api/users/ or /api/accounts/
```

With a *Match* key and an operator (`match.urlKey`, `match.urlOperator`):

```
# Host Equals: this host only, on any port, not its subdomains
api.example.com        # https://api.example.com/x, https://api.example.com:8443/x; not sub.api.example.com

# Host Wildcard
*.example.com          # https://api.example.com/x; not https://example.com/

# Path Equals: the path exactly, whatever the query string
/v1/users              # https://a.test/v1/users?page=2; not /v1/users/1

# Path Contains
/users/                # https://a.test/api/users/1; not https://a.test/x?next=/users/

# URL Equals: the whole URL, query string included
https://a.test/x?y=1   # only that URL

# URL Contains: * is a character here
a*b                    # https://a.test/a*b

# Path Regex, with Case sensitive ticked
^/V\d+/                # https://a.test/V2/users; not https://a.test/v2/users
```

## Dynamic Placeholders

Placeholders in a mock body (static mode) or patch payload are expanded per request. The full supported set:

| Placeholder | Expands to |
|---|---|
| `{{timestamp}}` | Current time as ISO 8601 (`2026-07-23T12:34:56.789Z`) |
| `{{timestamp_ms}}` | Current time as epoch milliseconds |
| `{{date}}` | Current date (`YYYY-MM-DD`) |
| `{{time}}` | Current time (`HH:MM:SS`) |
| `{{guid}}` | A random v4-style UUID |
| `{{randomInt}}` | Random integer 0–999 |
| `{{randomInt:max}}` | Random integer 0–`max` (e.g. `{{randomInt:50}}`) |
| `{{randomFloat}}` | Random float 0–100 with 2 decimals |
| `{{randomString}}` | Random 10-char alphanumeric string |
| `{{randomString:len}}` | Random string of `len` characters (e.g. `{{randomString:8}}`) |
| `{{randomEmail}}` | Random `name###@domain` email |
| `{{randomBool}}` | `true` or `false` |
| `{{request.url}}` | The intercepted request's URL |
| `{{request.method}}` | The intercepted request's method |

## Mock Response Examples

### Success Response (static mode)
```json
{
  "success": true,
  "data": { "id": "{{guid}}", "name": "John Doe", "email": "{{randomEmail}}" },
  "timestamp": "{{timestamp}}"
}
```

### Patch Response (patch mode)
Given a real API response of `{ "user": { "name": "Real", "role": "user" }, "count": 3 }`, this patch:
```json
{ "user": { "role": "admin" }, "count": null }
```
produces `{ "user": { "name": "Real", "role": "admin" } }` — `role` is overwritten, `count` is deleted, everything else is preserved.

## Keyboard Shortcuts

- `Alt+Shift+M`: Toggle extension on/off (global, works on any page)
- `Alt+Shift+E`: Create new rule (**E**ditor) — opens the in-page overlay on the active tab, falling back to the options page where the overlay can't run (global, works on any page). Either shortcut can be changed at `chrome://extensions/shortcuts`
- `Ctrl+N`: Create new rule (in popup)
- `Ctrl+F`: Focus search box (in popup)
- `Ctrl+T`: Check all rules' syntax (in popup)
- `Ctrl+R`: Refresh data (in popup)
- `Escape`: Close popup
- **Switch to the next scenario** has no default key: assign one at `chrome://extensions/shortcuts`. It applies the scenario after the one in force (the first, from "Custom"), and the toolbar tooltip names it.

## Advanced Features

### Rule Templates
The rule editor — the same one whether it opens over your page or on the
options page — offers eleven presets: GraphQL Mock, Patch Response, Block Request, Slow Request,
Redirect to localhost, CORS Unblock (headers), Custom User-Agent (headers), User-Agent presets for
iPhone (Safari), Android (Chrome) and Googlebot, and Modify request body (JSON patch).

The two header templates are deliberately scoped to `localhost` and `127.0.0.1` (any port) rather
than every site, because a CORS-disabling rule left on `*` is a real security
downgrade, not just a mocking convenience. Widen them only when you mean to.

- **Redirect to localhost** uses the anchored regex `/^https?:\/\/[^/]+\/(api\/.*)/` and sends `…/api/…` on any host to `http://localhost:3000/$1`.
- **CORS Unblock** also sets `Access-Control-Allow-Methods: GET, POST, PUT, PATCH, DELETE, OPTIONS`. Credentialed requests need a specific origin plus `Access-Control-Allow-Credentials: true` on a host-scoped pattern.

### Import/Export
Both live in the popup's **Data** tab.
- Export downloads your rules as a JSON file, for backup or sharing. Export omits hit counts and other runtime fields.
- Import takes JSON pasted into the panel, with a "Keep existing rules" option
  for merge-versus-replace. "Keep existing rules" appends after your rules and skips exact duplicates of rules from a SpliceTap export; rules converted from other tools (Requestly, ModHeader, Charles, Resource Override) are not de-duplicated, so importing the same export twice adds them twice. Replace mode asks for confirmation. The popup has no file picker: a Chrome popup closes the
  moment an OS dialog takes focus, which would discard the import mid-flow.
- **Import from a file**: the Data tab's **Choose a file…** opens the options page at its import section. Choose a file with the file input, or drop it on the drop zone (which is also a button: Enter or Space opens the file dialog). It takes everything the paste takes — a SpliceTap export, or an export from Requestly, ModHeader, Resource Override or Charles — and HAR files. What the file holds is shown first; nothing is written until you press Import (or the converter's button), and the same replace confirmation and report follow. Files over 100 MB are refused. The popup and the options page share one import flow (`src/import-flow.js`).
- **HAR files** (`src/importers/har.js`; save from DevTools' Network panel with "Save all as HAR with content"): each fetch and XHR call becomes a mock — one per method and URL (the redacted path, as Capture and DevTools' **Mock selected** make it), the last response winning — with the response's status, `Content-Type` and body (base64 bodies decoded when they are text). No other header is copied, so `Authorization`, `Proxy-Authorization`, `Cookie` and `Set-Cookie` never reach a rule. "HAR files: include every request type" also takes entries that are not fetch or XHR (a HAR from another tool has no `_resourceType`). An entry whose body is over 1 MiB, is not text, is missing from the file, or whose status a mock cannot serve is skipped, and the import stops at 500 mocks; the report lists every skipped request (URL redacted) with the reason. The mocks go into a **new group named after the file, switched off**, so nothing changes until you switch the group on; they are added in one write that leaves your existing rules untouched.
- Every imported rule is validated, and invalid ones are skipped rather than
  failing the whole batch. Skipped or invalid rules are listed with reasons.
- **From ModHeader, Resource Override and Charles**: paste a ModHeader profile export, a Resource Override export, or a Charles XML export (Rewrite, Map Remote, Block List) and choose **Convert N … rules**; what can't be expressed is skipped with the reason.
- **Groups**: when you have groups, export writes `{ version: 2, rules, groups }`; import reads it (and the older array format).
- **Scenarios**: when you have saved scenarios, export adds them as a `scenarios` key beside the rules (an older SpliceTap ignores it). Importing an export that has some shows **Also import its N scenarios**, ticked: each scenario is added with its rule and group ids carried over to the ids the import stored them under (an exact duplicate maps to your existing rule), so it switches the imported rules, not others. Importing applies nothing. A name you already use gets " (2)"; a scenario left switching nothing, or past the limit of 50, is listed in the report with the reason.
- **From Requestly**: paste a Requestly export into Import and choose **Convert N Requestly rules**. Redirect, Cancel, Delay, Headers, Query Param, Modify Response (static and code), Modify Request Body (static), User-Agent and Replace rules are converted, with their URL conditions and page, resource-type, method and payload filters; Insert Script, local-file and compressed rules, and code request bodies are skipped, each with the reason, and anything approximated is listed as a warning. Requestly applies every matching rule while SpliceTap applies the first match, so review the order after importing.
- **Migration**: v1 rule files (no `type` field) load transparently — each rule is normalized to `type: 'mock'` with `response.mode: 'static'`

### Scenarios
A scenario is a named record of which rules and groups are switched on — "Staging", "Offline", "Happy path" — that you apply in one step.
- **Where**: the Rules tab's **Scenario** selector, above the groups. It shows the scenario in force, marked "(active)", or **Custom (switched by hand)**.
- **Save current as scenario…** records every rule's and group's switch as they are now, under a name of 1 to 60 characters (unique, ignoring case), and makes it the active scenario. Up to 50 scenarios.
- **Apply**: choose a scenario in the selector, then press **Apply** (choosing alone changes nothing, so arrowing through the list never discards switches you set by hand). Every rule and group it names is switched in **one storage write**, so the network rules are synced once and no page ever sees half a scenario. Rules and groups created after the scenario was saved keep their own state; ones it names that you have since deleted are ignored.
- **Custom**: switching any rule or group by hand afterwards — its switch, a group's switch, Toggle all, or an editor save that changes it — means no scenario is in force, and the selector says **Custom**. Adding, deleting, editing or reordering rules does not.
- **Rename** and **Delete** act on the scenario shown in the selector. Deleting a scenario switches and deletes nothing.
- **Keyboard command**: "Switch to the next scenario" (no default key; see Keyboard Shortcuts). The toolbar tooltip names the scenario in force: "SpliceTap: scenario "Staging"; 5 rules on".
- Scenarios are exported with your rules and offered on import (see Import/Export), and deleted by **Delete all SpliceTap data**.

### Popup & editor
- After a Delete, Ctrl+Z or Alt+Z undoes it. Action toasts stay until dismissed.
- **Move to top** is available in the rule list.
- **Groups**: the Rules tab has a group bar — create, rename and delete groups (optionally with their rules), switch a whole group on or off, and filter the list by group; each row has **Move to group**. Groups don't change precedence: the first enabled match in the full list still wins. Requestly groups are imported as groups.
- **History**: each rule keeps its last five versions; restore one from the row's **History** or the editor's **Versions**.
- Headers, request-header conditions and query parameters are edited as **name/value rows** (with a JSON view for power users).
- Saving a mock or block that would answer **every request on a site** asks you to confirm with a second Save.
- A new rule's method defaults to Any (`*`).
- A blank response body is served empty.
- Unsaved work in the editor is kept as a draft (per tab, in session storage) and offered back the next time the editor opens — "Restore your unsaved rule?" — so a dev-server reload no longer loses it.
- The editor's **Try a URL** box, and a **Captured response** panel when the rule was made from a capture.
- Under the header: **This tab: N intercepted · last 5 s ago** (or "Nothing intercepted on this tab yet"). Once anything was intercepted there, the line is a button that opens **Rules that fired on this tab**: each rule's name, hit count and last URL (redacted, as the log is), most hits first, announced to screen readers when it opens.
- **The toolbar badge, per tab.** On a tab where rules fired since it last loaded, the badge shows how many distinct rules fired there (teal), and its tooltip says so: "SpliceTap: 3 rules fired on this tab (12 requests); 5 rules on". Every other tab shows how many rules are on (blue). **CHAOS**, **REC** and **OFF** still replace the number on every tab. Both mocks answered in the page and, with the network observer on, header, query-parameter and all-request rules count. The count starts again when the tab loads a new page or its URL changes (a `#fragment` change alone keeps it), and is dropped when the tab closes. It is kept in session storage, so it survives the service worker restarting but not the browser.
- Rule rows show **Shadowed by …** when an earlier rule takes precedence for the same requests.
- The context-menu entry is "New SpliceTap rule for this site…".
- The popup footer counter is labelled "today".
- Rule rows show chips for **All requests** (block/redirect that reach every resource type), **Request body** rules, and **Code** responses — dashed and marked "off in Settings" while code responses are switched off.
- **Settings** has two opt-in switches: **Allow code responses** (runs your JavaScript inside the pages you test), and **Show header, query-param and all-request rules in the log**, which asks Chrome for the optional `webRequest` permission when you switch it on and gives it back when you switch it off.

### Capture — build a rule from a real response
Mocking an endpoint normally starts with retyping its payload by hand, and patch
mode is worse: you have to know the real response's shape before you can decide
which fields to change.

Capture removes that step. Switch it on in the popup's **Data** tab, trigger the
request you care about, and the real response is recorded. Each capture then
offers two buttons:

- **Mock** — a rule replaying that exact status, content type and body, opened in
  the editor over the page (or on the options page) with the captured response
  shown beside it.
- **Patch** — a rule that lets the real response through and merges your changes
  into it. Offered only when the captured body is a JSON object; open the
  capture's response in Chrome's Network tab to see which fields exist to change.

The rule stays **off** while you look at it in the editor, so nothing starts
intercepting before you save; **Save switches it on** (the "Rule enabled" switch
beside the name is already ticked — untick it to save the rule off, and the
saved message then says so). Captured URLs are redacted like the log, so a URL
that carried a secret parameter yields a pattern containing `[redacted]` — edit
it before saving.

Capture is the one feature that records response bodies, so it is deliberately
bounded: off until you switch it on, a **REC** badge on the toolbar icon the
whole time it is running, at most 25 textual responses of up to 100 KB each, and
session storage only — cleared when the browser closes, or by you, at any time.

### Chaos Mode
Fails a configurable percentage of requests at random, for exercising retry and
error handling. Enable it in the popup's **Settings** tab.

**It is global and unscoped.** Unlike rules, it has no URL pattern — while it is
on it fails requests on *every* site, not just the one you are testing. The
toolbar icon shows a red **CHAOS** badge the entire time it is active, so you
can see at a glance that failures are being injected deliberately rather than
debugging a problem that isn't real.

### DevTools Panel
Open Chrome DevTools and select the **SpliceTap** panel. Because mocked/blocked/delayed/redirected requests never reach the real network stack (and so can't appear in the normal Network tab), the panel instead shows SpliceTap's own interception log: it polls the background service worker every 3 seconds and renders each applied rule (method, URL, rule name, type, status, relative time), newest first. Delays and redirects show the status the page finally received (and where a redirect went); chaos failures and skipped patches appear too, with a note saying why. Header, query-param and all-request rules are applied by Chrome's network layer, which does not report which rule fired; switch on **Show header, query-param and all-request rules in the log** in Settings and SpliceTap matches those requests itself (marked "Seen on the network") and counts their hits. Each row's rule name opens that rule in the editor, **Disable rule** switches it off, and **View response** shows the captured response when Capture recorded one. A "Clear" button empties the log, and **Export HAR** downloads the whole log as a HAR 1.2 file, with response bodies from Capture where one matches.

The panel has two views, **Intercepted** (the log above) and **All requests**. Arrow keys, Home and End move between them.

**All requests** lists every request DevTools saw finish in the inspected tab: what it had already recorded when the panel opened, then each new one, newest first. It comes from DevTools' own network API, so it needs no extra permission. Requests a rule mocked or blocked never reach the network, so they appear only under Intercepted. Columns are method, status, type, URL (redacted as in the log), size and time. The filter matches any of method, status, type and URL. The list keeps the latest 500 requests and empties when the page navigates, unless **Preserve log** is ticked. **Pause** holds new requests until you resume, and **Clear** empties the list.

Open a row (its URL is a button) for what you can make from it:
- **Mock** copies the status, the `Content-Type` and the response body (base64 bodies are decoded when the type is text).
- **Patch** starts a patch-mode mock with an empty patch. It is offered only when the body is a JSON object.
- **Block** makes a block rule for this method, URL and resource type.
- **Delay** makes a 1-second delay rule.

Mock, Patch and Delay are offered for fetch, XHR and EventSource requests only, and Mock and Patch only when there is a status to serve and the body is text. The rule matches the method and the URL's path as `*<path>*` (a token-like path segment becomes `*`), plus the GraphQL operation name when the request names one. It is saved switched off and opened in the editor over the inspected page (or on the options page when that page has no SpliceTap, such as a `chrome://` page), as a capture is, and **Save** there switches it on. No request or response header other than `Content-Type` is copied, so `Authorization`, `Proxy-Authorization`, `Cookie` and `Set-Cookie` never reach a rule.

Tick rows (Shift-click ticks a range, and **Select all shown** ticks every row the filter shows), then choose **Mock selected (N)**. This creates one mock per method and URL, from the latest response, in a new group named "DevTools mocks <date and time>". The group is created **switched off**, so the mocks do nothing until you choose **Switch group on** (or switch the group on in the popup). The group and its mocks are added in one write, after the rules you already have. No existing rule is written back, so a rule changed elsewhere at the same moment keeps that change. The status line says how many repeats were merged and how many rows were skipped, and why (a body that is not text, not a fetch or XHR call, no status a mock can serve, a body over 1 MiB, or a body DevTools did not hand over). More specific paths come first in the group, so a mock for `/api/items` does not answer `/api/items/7` in place of its own.

**Why not matched?** on any row shows which rule handled the request, if the log has one. Otherwise it shows the three closest rules that are switched on, each with the conditions it fails: URL, method, header, GraphQL, payload, page domain, resource type or call filter. Rules are ranked by how many conditions hold, then by rule order. A header, query-param or all-request rule whose conditions all hold is listed as "Network-layer rule", since Chrome applies those and does not say which ones it applied. A rule that matches every condition now but was not logged for the request is named as such. It may have been off, or different, when the request was made. Each rule name opens that rule in the editor. The request's headers (Chrome's real request headers, including those the browser adds) and a request body of up to 64 KiB are compared.

## Technical Details

### Architecture
SpliceTap intercepts requests through **two independent mechanisms**, depending on rule type:

- **MAIN-world fetch/XHR monkey-patching** (`content/injected.js`) handles `mock`, `block`, `delay`, `redirect` and `requestBody` (request-body rules apply to `fetch` and XHR only). A content script declared with `"world": "MAIN"` and `run_at: "document_start"` injects the interceptor before any page script runs, in all frames, including about:blank, srcdoc, blob: and data: frames. The interceptor wraps `window.fetch`, `XMLHttpRequest` and `EventSource` so it can synthesize, reject, delay, or reroute requests entirely in-page — these requests never touch the network stack.
- **`chrome.declarativeNetRequest` dynamic rules** (`service_worker/dnr.js`) handle `headers` and `queryparams`, and the non-fetch/XHR half of `block` and `redirect` rules that apply to all requests. These are real network-layer modifications applied by the browser, so they affect traffic the in-page interceptor can't see (and correctly show up in the normal DevTools Network tab). Earlier rules in the list get higher DNR priority, so first match wins there too.
- **Network observer** (`service_worker/background.js`, opt-in): with the optional `webRequest` permission granted, non-blocking listeners match each request against the enabled network-layer rules and log the hits. It observes; it never changes a request.

Supporting pieces:
- **Shared UMD modules** (`src/placeholders.js`, `src/matcher.js`, `src/patch.js`) contain the single canonical copy of the placeholder engine, matcher, and JSON Merge Patch logic. The same files load in the MAIN world (as plain scripts), in the service worker (via side-effect import + global), and under Jest (as CommonJS), so the logic never diverges.
- **Service Worker** (`service_worker/background.js`): holds rules/settings/stats in memory, persists via `src/storage.js`, broadcasts state to all tabs on every change, syncs declarativeNetRequest rules, and keeps the in-memory interception-log ring buffer.
- **Content relay** (`content/content.js`): an ISOLATED-world script that syncs rule state between the background worker and the page, and forwards interception-log messages from the interceptor to the background worker.

### Frames and lifecycle
- **Frames**: about:blank, srcdoc, blob: and data: frames, and about:blank popups, are intercepted. A data: frame's earliest requests are held briefly until its rules arrive (see Known Limitations).
- **After installing or updating SpliceTap, reload open tabs.** Until then a tab with no content script ignores rules, and the popup shows a "Reload this tab" banner. A tab left open across an extension update stops mocking.

### Permissions
- `storage` — persist rules and settings locally
- `unlimitedStorage` — lifts `chrome.storage.local`'s 10 MB limit, so many rules and large mock bodies fit (P6-10). Chrome shows no install warning for it, and it changes nothing about where data is kept: on this device only.
- `contextMenus` — the right-click "create rule" entry
- `declarativeNetRequestWithHostAccess` — apply `headers` / `queryparams` rules, and block/redirect rules that apply to all requests, at the network layer, scoped to the host(s) a rule's URL pattern matches
- `userScripts` — code responses only (off by default): each rule's code is registered as a user script and runs in Chrome's user-script world, never compiled in the page. Chrome keeps it inert until you turn on **Allow User Scripts** for SpliceTap.
- `webRequest` (**optional**, not granted at install) — requested only when you switch on "Show header, query-param and all-request rules in the log", and removed when you switch it off. While held, the service worker sees request URLs so it can tell which network-layer rule matched; it logs only matching rules, with redacted URLs.
- `<all_urls>` (host permission) — the in-page interceptor and rule-editor overlay need to run on whatever site you're mocking; there's no way to know that site in advance. Both scripts are injected on every page load (even when SpliceTap is toggled off or has no rules for that origin) because MV3 content-script injection is static, declared per-manifest, not computed per-request; the interceptor checks the active/rules state internally before doing anything, and the overlay stays dormant until invoked. Scoping injection to only origins with enabled rules (e.g. via `chrome.scripting.registerContentScripts`) is a possible future tightening, tracked as a follow-up rather than done here.

### Single Purpose & Privacy
SpliceTap's single purpose is local API request mocking and modification for development/testing. It does not collect, transmit, or sell any data: every rule, setting, and log entry stays in `chrome.storage` on your device (see Privacy & Security below), and nothing in the codebase makes a network request on the extension's own behalf.

### Browser Compatibility
- **Chrome**: 120+ (`minimum_chrome_version` is 120), and what the test suites run against
- **Other Chromium browsers** (Edge, Brave, …): expected to work, not yet tested
- **Firefox / Safari**: not supported in this release (out of scope)

### Privacy & Security
- **Local Storage Only**: All rules and settings are stored locally on your device
- **No Data Collection**: No analytics, tracking, or remote data sharing
- **Interception log**: The DevTools log holds only request metadata (URL, method, rule name/type, status) for the last 200 intercepted requests, in session storage that clears when the browser closes — never bodies
- **Capture**: The one feature that stores response bodies, only while you switch it on, in the same session storage (see [PRIVACY.md](PRIVACY.md))
- **HAR export**: writes the log to a file you download; it includes captured response bodies, which are not redacted (URLs are)
- **All requests (DevTools)**: the list lives only in the open panel and is gone when DevTools closes. A rule made from a row copies the response body and `Content-Type`, never a credential header, and its URL pattern is redacted
- **Code responses**: off by default; when on (and Chrome's Allow User Scripts is on), your code runs as a user script on the page you are testing — it can reach that page's DOM, but the page cannot read your code
- **CSP Compliant**: No inline scripts in extension pages; DevTools panel logic lives in `devtools/panel.js`

### Known Limitations

#### What each rule type reaches

| Request source | mock / delay / request body | block / redirect | headers / query params |
|---|---|---|---|
| Page and frame fetch / XHR | yes | yes | yes |
| Web Worker, SharedWorker, Service Worker fetch | no | no | yes |
| EventSource | mock and delay yes (a mock's body is sent as server-sent events) | yes | yes |
| navigator.sendBeacon | no | yes, with "all requests" (the call still returns `true`) | no |
| WebSocket | no | yes, with "all requests" (the handshake fails) | no |
| `<script src>`, stylesheets, images, page navigation | no | yes, with "all requests" ticked (Replace too) | no |
| Scripts, styles, images and other files a page's **service worker** answers from its cache | no | no | no |

- Mock, delay and request-body rules act on **fetch and XHR only**. Block and redirect reach scripts, styles, images and navigations only when "Also apply to scripts, images, styles and pages" is ticked (see Rule Types).
- **Pages run by a service worker.** When a service worker controls the page, a file it answers from its cache never reaches the network, so declarativeNetRequest never sees it: block and redirect rules (even with "all requests" ticked), header rules and query-parameter rules do not apply to it. The page's own fetch and XHR calls are still handled by the in-page rules. The interception log and hit counts show this correctly: they count only what SpliceTap or Chrome applied. To test such a rule, open DevTools → Application → Service workers and tick **Bypass for network**, then reload.
- Until a page (or frame) has received its rules, its first fetch, XHR and EventSource requests are **held for up to 300 ms** so they are matched once the rules arrive; after that nothing is held. A synchronous XHR can't wait and passes through, and so does a call through `fetch` or `XMLHttpRequest` taken from a frame that has since been removed (the "clean realm" pattern). A held XHR fires `loadstart` from inside `send()`, as natively, but its upload's `loadstart` fires when the request leaves. An `EventSource` created while requests are held is a stand-in for the real one: `EventSource.prototype`'s members work on it, but the events it passes on have `isTrusted: false`.
- **Request bodies are read only when a rule needs them.** A fetch body is read before sending only when a GraphQL or payload rule's URL and method match the request. A streamed body (`ReadableStream`, `duplex: 'half'`) is never waited on and so never matches those conditions; a redirect or request-body rule that matches one reads the whole stream before sending it on.
- **Wrappers read as native code.** `Function.prototype.toString` prints `function fetch() { [native code] }` for every function SpliceTap installs, in every frame it runs in, including when one frame's `toString` is asked about another frame's `fetch`. A same-origin document SpliceTap never runs in (one whose URL no content-script pattern matches) has the browser's own `toString`, which prints the wrappers' source.
- A **delayed XHR** fires `loadstart` when the request actually leaves, after the delay, rather than immediately. `fetch` is unaffected.
- Rules created from the *CORS Unblock* or *Custom User-Agent* templates before 10 October 2026 used a pattern that missed local ports; recreate them from the template.
- **Code on the real response reads the whole body first.** A streamed response (NDJSON, a long poll, a slow download) is read to its end before the code runs, so the page receives nothing until the server finishes, for up to 30 seconds after the headers: a body still arriving then (or past 1 MiB) passes through as it is, from its first byte, and the code never sees it. A server-sent event stream (`text/event-stream`) never ends, so it is not waited for at all: over fetch or XHR it passes through at once, unread, and an `EventSource` connects natively, so code on the real response never applies to one. A synchronous XHR is not handled (as for every code response), and the XHR re-issue has the differences listed for patch mode below.
- XHR **patch mode** re-issues the request through `fetch`, with what the native `send()` would have sent: the same body (a Document is serialised, with an XML or HTML `Content-Type` when the page set none), every header (one set twice is sent as `first, second`), the method as written (only DELETE, GET, HEAD, OPTIONS, POST and PUT are upper-cased) and `credentials: 'include'` only when `xhr.withCredentials` is set. The response is decoded as XHR decodes it (byte order mark, `overrideMimeType()` charset, the response's charset, an XML declaration, `x-user-defined`), and `progress` and `readystatechange` fire as Chrome fires them (at most one `progress` per 50 ms, `loaded` in bytes). What remains different:
  - a response document (`responseXML`, `responseType: 'document'`) reports the response's URL in `URL`, `documentURI` and every node's `baseURI`, but URLs an element resolves itself (`a.href`, `img.src`, `form.action`) still resolve against the page's;
  - HTML returned as a document is not decoded by its `<meta charset>`;
  - on a cross-origin response that does not expose `Content-Encoding`, a gzip body's `progress.total` is the compressed length until `loaded` passes it;
  - the XHR's state (`status`, `responseText`, …) is non-enumerable but still own properties: `Object.keys(xhr)` is `[]`, `Object.getOwnPropertyNames(xhr)` is not.
- A mocked `Response` has no own properties: its `url`, `status`, `ok`, `type`, `redirected` and `clone()` are read through `Response.prototype`, whose getters SpliceTap wraps (masked as native code) once the first mocked or patched response is made. `Document.prototype.URL`/`documentURI` and `Node.prototype.baseURI` are wrapped the same way once a mocked or patched XHR returns a document. A page that later replaces those getters itself drops the overrides; one that has frozen the prototype gets non-enumerable own properties instead.
- A mocked 204, 205, 304 or HEAD response has an empty body stream, as Chrome's real ones do, not `body === null`.
- `headers` / `queryparams` rules, and block/redirect rules that apply to all requests, **cannot** use `match.headers` or `match.graphql` conditions — the network layer can't express them, so the editor rejects those combinations.
- Network-layer log entries are SpliceTap's own match of the request against the rule ("Seen on the network"); Chrome does not say which rule it applied. A headers rule with both request and response operations is logged once, without a status.
- **Firefox** support is out of scope for this release.
- Headers a page adds by patching `XMLHttpRequest.prototype.send` are not visible to `match.headers`.
- A mocked **3xx** with a `Location` is followed as the browser would — for `fetch` (honouring `redirect: 'manual'` and `'error'`) and for XHR (301/302/303 become GET, 307/308 keep method and body, at most 20 hops; each hop can itself be mocked).
- A mocked cross-origin `no-cors` fetch is readable, where a real one would be opaque.
- URL redaction matches parameter names that *contain* words such as `key` or `code`, so harmless names like `keyword` are redacted too.
- On pages whose CSP restricts Trusted Types policy names, a mocked `responseType: 'document'` holds the response as plain text and the page records one policy violation.
- **Replace part of the URL, for all requests.** Chrome's network layer takes one regular expression for a Replace rule, the one that finds `from`, so a Replace rule that applies to all requests has `*` as its URL pattern and no Host or Path condition beside it (put that part of the URL into `from`); in the page, fetch and XHR keep any condition. Its regex `from` is limited to what Chrome runs: no lookarounds or backreferences, ASCII only, at most 6 groups. A Replace whose result is not an `http(s)` URL is skipped in the page, logged with the reason.
- **Host and path conditions.** The host never includes the port, so a Host condition matches the same host on every port (write the port in a URL condition: `*://localhost:3000/*`). The path never includes the query string or fragment. On header, query-parameter and all-request rules, a Host or Path condition cannot be a regular expression, because Chrome runs a regex on the whole URL only; and Chrome is not told about the page's relative spelling, so a URL Equals or Wildcard starting with `/` is matched from the path there (as before for `/`-wildcards).
- **DevTools All requests** shows only what DevTools recorded. It holds the latest 500 requests. A request made before DevTools was opened on the tab is not listed. Mocked and blocked requests are not listed either (see Intercepted). A response body DevTools does not keep (a large download, a request from before a navigation) cannot be mocked from its row.
- **Why not matched?** compares the request's headers as Chrome sent them, which include headers the browser adds (`User-Agent`, `Accept-Language`, …) that the page's own code did not set, so a header condition can hold here and fail in the page. A request body over 64 KiB is not compared, so GraphQL and payload conditions read as unmet. "Handled by" comes from the interception log: a rule that is not logged (a header or query-param rule while logging of network-layer rules is off) never shows as handling a request.

## Data Management

### Storage Structure
`chrome.storage.local` holds these keys. The rule shapes below are what an export (popup, Data, Export) writes, minus the runtime fields (`hitCount`, `testStatus`, `testError`, `dnrRuleId`) that an export leaves out.
```javascript
{
  "spliceTapRules": [
    {
      "id": "rule_123456789",
      "name": "User Profile API",
      "enabled": true,
      "type": "mock",                 // mock | block | delay | redirect | headers | queryparams | requestBody
      "groupId": "grp_auth",          // optional; absent means ungrouped
      "created": "2026-01-01T00:00:00Z",
      "lastModified": "2026-01-01T00:00:00Z",
      "match": {
        "method": "GET",              // GET | POST | ... | * (any)
        "url": "*/api/users/*",
        "urlKey": "url",              // optional: url (default) | host | path — what "url" is compared with
        "urlOperator": "auto",        // optional: auto (default: from the pattern's syntax) | equals | contains | wildcard | regex
        "caseSensitive": false,       // optional: true compares case-sensitively, for every operator
        "headers": {},                // optional; all must match (case-insensitive name, substring value)
        "graphql": { "operationName": "getUser" },  // optional; GraphQL-capable rules in the page
        "pageDomains": ["localhost"], // optional; only when the page is on one of these domains
        "payload": { "path": "user.role", "operator": "equals", "value": "admin" },  // optional; in-page rules
        "callFilter": { "mode": "first", "n": 1 }   // optional; first | after | every
      },
      "response": {                   // mock type only
        "statusCode": 200,
        "statusText": "OK",
        "headers": { "Content-Type": "application/json" },
        "body": { "id": 123, "name": "John Doe" },
        "bodyText": "{ \"id\": 123, \"name\": \"John Doe\" }",  // optional; the JSON body as typed, served instead of body
        "delay": 0,
        "mode": "static",             // static | patch | code
        "patch": {},                  // JSON Merge Patch, used when mode === 'patch'
        "code": "return { ...response.json, beta: true };",  // mode 'code': the body of an async function
        "codeInput": "response"       // optional, mode 'code' only: 'request' (default) or 'response' (the code also gets the real response)
      }
    },
    {
      "id": "rule_987654321",
      "name": "Force debug flag",
      "enabled": true,
      "type": "requestBody",          // POST, PUT, PATCH, DELETE or * (not GET/HEAD)
      "created": "2026-01-01T00:00:00Z",
      "lastModified": "2026-01-01T00:00:00Z",
      "match": { "method": "POST", "url": "*/api/orders" },
      "requestBody": {
        "mode": "patch",              // static | patch
        "patch": { "debug": true }    // mode 'static' uses "body" instead
      }
    }
  ],
  "spliceTapGroups": [ { "id": "grp_auth", "name": "Auth", "enabled": true } ],
  "spliceTapScenarios": [
    {
      "id": "scenario_1767225600000_k3j9x2",
      "name": "Staging",              // 1 to 60 characters, unique; at most 50 scenarios
      "ruleStates": { "rule_123456789": true, "rule_987654321": false },
      "groupStates": { "grp_auth": true },
      "created": "2026-01-01T00:00:00Z"
    }
  ],
  "spliceTapActiveScenario": "scenario_1767225600000_k3j9x2",  // or null: "Custom" (switched by hand)
  "spliceTapActive": true,
  "spliceTapStats": { "intercepted": 156, "rulesCount": 12, "lastReset": "2026-01-01T00:00:00Z", "lastUpdated": "2026-01-01T00:00:00Z" },
  "spliceTapSettings": {
    "theme": "auto", "debugMode": false,
    "shortcuts": { "toggle": "Ctrl+Shift+M", "newRule": "Ctrl+Shift+N" },
    "chaosMode": { "enabled": false, "failureRate": 0.1 },
    "observeNetworkRules": false, "allowCodeResponses": false
  },
  "spliceTapRuleHistory": { "rule_123456789": [ { "savedAt": "2026-01-01T00:00:00Z", "rule": { /* an earlier copy of the rule */ } } ] }
}
```
`match.resourceTypes` (e.g. `["script", "image"]`) is also valid, but only on header and query-param rules and on block/redirect rules with `appliesTo: "all"`. Type-specific fields also include `delayMs` (delay), `redirect.destination` (redirect), `redirect.mode` and `redirect.replace` (redirect: `{ "mode": "replace", "replace": { "from": "staging.example.com", "to": "localhost:3000", "regex": false } }` replaces part of the request's own URL; `mode` absent or `"url"` is a destination redirect), `appliesTo` (`"page"` or `"all"`, block and redirect only), `headersMod` (headers), and `queryParams` (queryparams). `dnrRuleId` is allocated internally by the background worker for declarativeNetRequest-backed rules. `spliceTapRuleHistory` keeps up to 5 earlier versions per rule (about 500 KB in all); the history of a deleted rule is kept for 24 hours. An export with groups is `{ "version": 2, "exportedAt": …, "rules": [...], "groups": [...] }`; without groups it is `{ "exportedAt": …, "rules": [...] }`. Either gains a `"scenarios": [...]` key (the stored shape) when any scenario is saved.

**How much is stored.** With `unlimitedStorage` there is no 10 MB ceiling: saves are not refused or warned about as the store grows. The popup's **Data** tab (under "On this device") and the options page (**Stored data**) show the usage meter — "Storage: 1.2 MB used" — and what it is made of: rules, rule history (`spliceTapRuleHistory` and the deleted-rule history), and the other keys (settings, groups, scenarios, stats). Past 100 MB, a sanity line rather than a limit, the service worker logs a warning to its console; nothing is refused.

`chrome.storage.session` (memory only, gone when the browser closes) holds the interception log and, under `spliceTapTabHits`, each open tab's per-tab badge count: `{ "[tabId]": { "url": "https://app.example.com/orders", "since": 1767225600000, "requests": 12, "rules": { "rule_123456789": { "name": "User Profile API", "hits": 9, "lastUrl": "https://api.example.com/users/[redacted]" } } } }`.

## Contributing

We welcome contributions! Please see our [Contributing Guide](CONTRIBUTING.md) for details.

### Development Setup
```bash
git clone https://github.com/Nataraaj-Shanmugam/SpliceTap.git
cd SpliceTap
npm install
npm test                              # Unit suites (fast)
npm run test:e2e                      # Headless Chrome suites (~3 min)
npm run validate                      # Manifest + shipped-file checks
# Then load unpacked in chrome://extensions/ (Developer mode)
```

### Building a Store Package
```bash
./build.sh          # validate + test + lint, then write dist/splicetap-v<version>.zip
./build.sh --fast   # package only, skipping the gates
```

The ZIP contains only files `manifest.json` actually references — the allowlist is
derived by walking the manifest, so docs, tests, and tooling can never leak into a
release by accident. Upload the result at the
[Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole).

### Project Structure
```
SpliceTap/
├── manifest.json              # Extension manifest (MV3)
├── assets/icons/              # Toolbar and store icons
├── src/                       # Shared modules (UMD — one copy, loaded everywhere)
│   ├── rule-schema.js         # The one definition of a valid rule (editors + save boundary)
│   ├── rule-editor.js         # The one rule editor (in-page overlay + options page)
│   ├── placeholders.js        # Dynamic-response placeholder engine
│   ├── matcher.js             # URL / header / GraphQL / rule matching
│   ├── patch.js               # RFC 7386 JSON Merge Patch
│   ├── templates.js           # Rule templates + HTTP status reason phrases
│   ├── redact.js              # URL redaction for the interception log and captures
│   ├── common.js              # escapeHtml, id generation, shared limits
│   ├── storage.js             # chrome.storage wrapper, rule migration, edit history
│   ├── scenarios.js           # Scenarios: shape, capture, apply, cycling, import remap
│   ├── import-flow.js         # The import flow shared by the popup and the options page
│   ├── index.js               # CommonJS entry for tests
│   └── importers/             # Convert other tools' exports on import
│       ├── requestly.js
│       ├── modheader.js
│       ├── charles.js
│       ├── resource-override.js
│       └── har.js             # HAR files: fetch/XHR responses as mocks
├── service_worker/
│   ├── background.js          # State, sync, interception log, network observer, context menu
│   └── dnr.js                 # declarativeNetRequest rule mapping/sync
├── content/
│   ├── injected.js            # MAIN-world fetch/XHR/EventSource interceptor
│   ├── content.js             # ISOLATED-world state relay
│   └── overlay.js             # Mounts the rule editor over the current page
├── popup/                     # Toolbar popup (rules, data, settings)
│   ├── popup.html / popup.css / popup.js
│   ├── popup-helpers.js       # Pure helpers (groups, export payload, importer lookup, history text)
│   └── popup-host.js          # Fills the header's host label (kept out of inline script for CSP)
├── options/                   # Fallback host for the rule editor
├── devtools/
│   ├── devtools.html / devtools.js  # Panel registration
│   ├── panel.html             # DevTools panel markup
│   ├── panel.js               # Interception-log polling + rendering; All requests view
│   ├── panel-helpers.js       # Pure helpers for the panel: rule drafts from DevTools requests, bulk plans (UMD, unit-tested)
│   └── har.js                 # HAR 1.2 export of the log and captures (UMD)
├── scripts/
│   ├── validate-manifest.js   # Manifest + shipped-file validation
│   ├── package-extension.js   # Allowlist ZIP packager
│   └── chromium-text.js       # Chrome's stricter UTF-8 check for shipped files
├── docs/                      # GitHub Pages site (landing page + privacy policy)
├── build.sh                   # One-command store build → dist/
└── tests/                     # Jest unit suites; tests/e2e/ runs headless Chrome
```

## License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

## Support

- **Website**: [nataraaj-shanmugam.github.io/SpliceTap](https://nataraaj-shanmugam.github.io/SpliceTap/)
- **Privacy Policy**: [PRIVACY.md](PRIVACY.md) · [hosted version](https://nataraaj-shanmugam.github.io/SpliceTap/privacy.html)
- **Issues**: [GitHub Issues](https://github.com/Nataraaj-Shanmugam/SpliceTap/issues)

---

<div align="center">

Built by [Nataraaj Shanmugam](https://github.com/Nataraaj-Shanmugam) · MIT Licensed

</div>
