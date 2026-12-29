# The SpliceTap file, version 3

One plain JSON file holds rules, the named situations (scenarios) that use
them, environment values, recordings and files. It is made to be read, edited
by hand and kept in Git: UTF-8, two spaces of indent, one block per rule and a
fixed key order. Writing, reading and writing again gives the same bytes.

`splicetap-3.schema.json` beside this page is the exact definition. Check a
file with `npm run check:file -- path/to/file.json`.

## The outside

```json
{
  "format": "splicetap",
  "version": 3,
  "writtenBy": "0.2.0",
  "needs": { "app": "0.2.0", "features": ["variants"] },
  "pack": { "id": "pack_checkout", "name": "Checkout", "version": "4", "notes": "" },
  "groups": [],
  "rules": [],
  "scenarios": [],
  "environments": { "names": ["QA"], "values": [], "sites": [] },
  "recordings": [],
  "files": [],
  "watches": []
}
```

- `needs.app` is the lowest SpliceTap that may read the file. `needs.features`
  names what it depends on. If either is not met nothing is loaded, and the
  message says which version to get.
- If `needs` is met, fields this version does not know are kept and named,
  never dropped silently.
- `pack` is there only when the file is a shared pack.
- Every list but `rules` may be left out.

**Never in a file:** secret values (unless the person ticked "include secrets"
for a full backup), approvals of code, hit counts, which tab uses what, and
what is on now.

**Older files.** A file with no `version` (rules and `exportedAt`) and a
version 2 file (rules and groups) load for ever and mean what they meant.

**SpliceTap 0.1.0 opening a version 3 file.** A rule that uses something 0.1.0
cannot do is written with a type it does not know, such as `"mock@3"`. 0.1.0
lists such a rule as skipped, so no rule is ever half applied. Reading the
file, SpliceTap 0.2.0 takes the `@3` off again.

## A rule

Fields every rule has: `id`, `name`, `enabled`, `type`, `match`.
`type` is one of `mock`, `block`, `delay`, `redirect`, `headers`,
`queryparams`, `requestBody`, `socket`.

Fields any rule may have:

| Field | Meaning |
|---|---|
| `groupId` | the folder it is in |
| `packId` | the pack it came from |
| `always` | `true`: acts with every scenario too |
| `until` | how long it stays on: `{ "kind": "next" }` (next use only), `"reload"`, `"tab"` (the tab closes), `"day"` (end of today), or `{ "kind": "time", "minutes": 30 }`. Absent: until switched off. Which tab is never in a file |
| `then` | `"continue"` on a `delay` or `redirect` rule: also use the next rule that matches |
| `notes` | free text |

### `match`: which calls

| Field | Meaning |
|---|---|
| `url` | one pattern: contains, wildcard with `*`, or `/regex/`. Required; use `"*"` when `parts` says it all |
| `method` | one method or `"*"` |
| `methods` | a list of methods, used instead of `method` (which is then `"*"`) |
| `parts` | `{ "host": T, "path": T, "query": [Q] }`, all that are given must hold. `T` is `{ "op": "equals" / "contains" / "starts" / "wildcard" / "regex", "value": "..." }` (a regex has no slashes around it; host includes a port only if one is written). `Q` is `{ "name": "page", "op": "equals" / "present" / "absent", "value": "2" }`; a repeated name matches if any of its values does |
| `caseSensitive` | `true`: `url` and `parts` tell upper from lower case |
| `not` | up to 10 exceptions, each `{ "url": "pattern" }` or `{ "parts": {...} }`, optionally with `methods` |
| `headers` | `{ "Name": "text it contains" }` |
| `headerRules` | `[{ "name": "X-Env", "op": "equals" / "contains" / "absent" / "present", "value": "dev" }]` |
| `graphql` | `{ "operationName": "GetCart", "type": "query" / "mutation" / "subscription", "variables": [{ "path": "id", "operator": "equals" / "contains", "value": "7" }], "hash": "persisted query sha256" }`, at least one of them |
| `payload`, `callFilter`, `pageDomains`, `resourceTypes` | as in version 2 |

### `response` on a `mock` rule: the answer

`mode` is `static`, `patch` (change the real answer) or `code`. Fields of
version 2: `statusCode`, `statusText`, `headers`, `body`, `bodyText`, `delay`
(now up to 120000), `patch`, `patchStatus`, `code`. New ones:

| Field | Meaning |
|---|---|
| `ops` | patch mode, after `patch`: a list of `{ "op": ..., "path": "orders[*].price", ... }`. `set` (`value`), `remove`, `rename` (`to`), `first` (`n`), `repeat` (`n`), `shuffle` (`seed`), `emptyLists` (no path: every list in the top two levels), `null`, `type` (another type), `negate`. `"$first"` as a path is the first plain value, `"data.$first"` the first member of `data` |
| `replace` | patch mode, any text: `[{ "find": "...", "with": "...", "regex": false }]` |
| `codeSees` | code mode: `"answer"` when the function is `(request, response)` and the real answer is fetched first |
| `fault` | what goes wrong, see below |
| `sent` | "did the server get it?": `"lost"` sends the request and throws its answer away; absent or `"never"`: it is not sent (patch mode always sends it) |
| `file` | the body is a file: `{ "id": "sha256", "name": "bill.pdf", "type": "application/pdf", "size": 12345, "date": "...", "download": "bill.pdf" }`; its bytes are in `files` |
| `ready` | `true`: a body over 256 KB is kept in page memory, ready for synchronous calls, instead of being fetched on first match |
| `stream` | the body arrives in pieces: `{ "kind": "sse" / "text", "items": [{ "wait": 200, "event": "price", "id": "1", "retry": 3000, "data": "..." }], "repeat": 1, "end": "close" / "break" / "open" }` |
| `graphql` | `{ "data": ..., "errors": [...] }`: the body is made of these two |
| `seed` | text: `{{...}}` values are the same every time |
| `variants` | up to 20 named answers: `{ "id": "a1", "name": "Declined", ...any response field above }`. The rule's own fields repeat the active one |
| `active` | the id of the answer in use |
| `steps` | answers in order: `{ "list": [{ "variant": "a1", "until": U }], "end": "stay" / "again" / "real" / "next", "keep": false }`. `U` is `{ "kind": "calls", "n": 2 }`, `{ "kind": "time", "ms": 5000 }` or `{ "kind": "after", "method": "POST", "url": "pattern" }`. `keep`: go on counting after a reload |

A rule with `steps` may not have `match.callFilter`: one rule, one counter.

`fault` is `{ "kind": K }`. `K` is `offline`, `never` (never answers), `half`
(drops after half the body), `trickle` (`"ms"`: how long the body takes). In
patch mode `half` and `trickle` act on the real answer.

### The other types

- `delay`: `delayMs`, 1 to 120000.
- `redirect`: `{ "destination": "https://..." }`, or `{ "replace": [{ "find": "...", "with": "..." }] }`,
  or `{ "destination": "http://localhost:3000", "via": "splicetap" }`, where the
  destination takes the place of scheme, host and port, `"stripPath": "/api"` and
  `"addPath": "/v2"` change the path, and SpliceTap's own background worker makes
  the call.
- `requestBody`: `{ "mode": "static" / "patch" / "code", ... }`; code returns any of
  `{ "url", "method", "headers", "body" }`.
- `socket`: `{ "do": "refuse" }`, `{ "do": "script", "items": [{ "wait": 100, "send": "text" }, { "when": "contains this", "send": "..." }, { "wait": 0, "close": 1000 }], "repeat": 1 }`
  or `{ "do": "change", "from": "page" / "server", "drop": "contains", "find": "...", "with": "...", "delay": 0 }`.
  Used only on sites where Live connections is on.

## Scenarios

```json
{
  "id": "sc_expired", "name": "Expired card",
  "rules": ["rule_1", "rule_2"],
  "answers": { "rule_1": "a2", "rule_3": "steps" },
  "environment": "QA",
  "shaky": null,
  "notes": "The Pay button must say why.",
  "start": "https://qa.shop.in/cart",
  "watches": ["w1"],
  "recordingId": null, "unrecorded": "real"
}
```

`answers` gives the answer each rule uses; `"steps"` leaves it in order.
`unrecorded` (`real` or `fail`) is for a scenario made by recording.

`shaky` is `{ "where": "tab" / "site" / "pattern" / "all", "site": "shop.in", "pattern": "*/api/*", "percent": 10, "mix": ["offline", "slow", "500"], "mocks": false, "seed": "", "skipSignIn": true, "minutes": 30 }`.

## Environments

`names` is the list of environments. Each value is
`{ "name": "host", "values": { "QA": "qa.shop.in" } }`, or a secret:
`{ "name": "token", "secret": true }`. `sites` says which environment follows
which site: `{ "site": "qa.shop.in", "environment": "QA" }`. A rule uses a
value as `{{env.host}}` in patterns, targets, headers, query and bodies.

## Recordings, files and watches

- A recording is `{ "id", "name", "at", "page", "ignore": ["ts"], "calls": [{ "method", "url", "requestBody", "status", "statusText", "headers", "body" or "fileId" or "stream", "ms" }], "sockets": [{ "url", "items" }] }`, calls in the order they were made. `status` 0 is a call that got no answer; `"unread"` one whose answer could not be kept, with the reason. `ignore` names query parameters and JSON fields that change by themselves. Recorded text is served exactly as it is: `{{...}}` in it stays.
- A file is `{ "id": "sha256", "name", "type", "size", "base64" }`.
- A watch is `{ "id", "name", "match": {...}, "checks": [{ "kind": "count", "op": "exactly" / "atLeast" / "atMost", "n": 1 }, { "kind": "body" / "answer", "path", "op": "present" / "equals" / "contains", "value" }, { "kind": "status", "value": 200 }, { "kind": "time", "ms": 500 }], "beacons": false, "acrossReloads": false }`.
