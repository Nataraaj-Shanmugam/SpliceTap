# Why SpliceTap asks for what it asks for

SpliceTap intercepts and rewrites network requests, which means it necessarily
requests some powerful permissions. Broad permissions are exactly what a
malicious extension asks for too, so "trust us" is not good enough — this
document says precisely what each permission is for, and which code uses it, so
you can check rather than take our word for it.

Every claim below is verifiable against the source in this repository.

## The permissions

| Permission | Why it is needed | Where it is used |
|---|---|---|
| `storage` | Saves your rules, settings and statistics on your own device. | [`src/storage.js`](src/storage.js) — every read and write goes through `chrome.storage.local`, plus `chrome.storage.session` for the DevTools interception log. Recordings, files and pictures are in the extension's own IndexedDB: [`src/body-store.js`](src/body-store.js). |
| `contextMenus` | Adds the right-click "New SpliceTap rule for this site…" entry that opens the rule editor in the side panel with the current site pre-filled. | [`service_worker/background.js`](service_worker/background.js), `setupContextMenus()`. |
| `declarativeNetRequestWithHostAccess` | Applies the `headers` and `queryparams` rule types, and the scripts/images/pages half of block and redirect rules that apply to all requests. These edit requests at the network layer, which the page-level interceptor cannot reach. The `WithHostAccess` variant only acts on sites your own rules match. | [`service_worker/dnr.js`](service_worker/dnr.js). |
| `alarms` | Ends a rule at the time you gave it, turns off shaky network, and makes one backup of your rules a day. | [`service_worker/workspace-messages.js`](service_worker/workspace-messages.js), [`service_worker/library.js`](service_worker/library.js). |
| `sidePanel` | The side panel, which lists the calls of the page in front of you. It listens to a page only while it is open on it. | [`panel/`](panel/), [`service_worker/panels.js`](service_worker/panels.js). |
| `scripting` | Three things: puts the file that switches live connections on into the sites you picked, and no other; asks a tab which frames it has, so the panel can listen to each; marks a tab before "Reload without SpliceTap" and in a page check. No code from outside the package is ever injected with it. | [`service_worker/workspace-messages.js`](service_worker/workspace-messages.js), [`service_worker/sweep.js`](service_worker/sweep.js), [`ui/feed.js`](ui/feed.js). |
| `unlimitedStorage` | Lets recordings, files and the pictures of page checks take more than the 10 MB Chrome gives an extension. The manager's Storage page says how much there is of each and deletes it. | [`src/body-store.js`](src/body-store.js). |
| `webRequest` — **optional**, not granted at install | Only if you switch on "Show header, query-param and all-request rules in the log" in Settings: Chrome then asks you, and SpliceTap gives the permission back when you switch it off. Non-blocking listeners compare each request with your network-layer rules and log the ones that match (redacted URL, rule name). They observe; they never change, delay or block a request, and nothing is sent anywhere. | [`service_worker/background.js`](service_worker/background.js), the network observer; URL redaction in [`src/redact.js`](src/redact.js). |
| `userScripts` | Only for **code responses**, which are off by default. The JavaScript you write into a mock rule is registered with Chrome's User Scripts API and runs in Chrome's isolated user-script world on the pages you test, never compiled inside the page. Chrome keeps the API closed until you turn on **Allow User Scripts** for SpliceTap (chrome://extensions → SpliceTap → Details; Developer mode before Chrome 138), and SpliceTap registers nothing while "Allow code responses" is off in Settings. | [`service_worker/code-responses.js`](service_worker/code-responses.js) registers; [`src/code-bridge.js`](src/code-bridge.js) runs the code and answers the interceptor. |
| `host_permissions: <all_urls>` | The interceptor has to run on whichever site you are debugging, and there is no way to know in advance which site that is — it is your app, on your machine. You can limit it in Chrome (SpliceTap → Details → Site access), and put a site on SpliceTap's own **Never** list, where even the interceptor stays out. The same permission lets the background worker reach a server that you mapped, and lets a page check take pictures of its own window. | Declared in [`manifest.json`](manifest.json); the interceptor is [`content/injected.js`](content/injected.js). |

## What SpliceTap does not do

- **No requests to us or to anyone you did not choose.** SpliceTap contacts only
  your own API and any address you mapped, when your page makes a call or you
  press a button such as Test. There is no backend, no analytics, no error
  reporting and no update check.
- **No account, no sign-in, no sync.** Nothing to log into and nothing to sync
  to. Your rules exist only on the device you created them on.
- **The DevTools log never stores bodies.** It keeps metadata only — timestamp,
  URL, method, rule name and type, status code — capped at 200 entries in
  session storage, which is cleared when the browser closes.
- **Answers are stored only when you ask.** The list of calls in the side panel
  and in DevTools is in the memory of the page and is gone with it. An answer is
  written to storage only by Capture (popup → Data, off by default, a **REC**
  badge while it is on, at most 25 textual answers of up to 100 KB, in session
  storage), by a recording you start (a badge while it runs), by a page check,
  or when you make a mock of a call. All of it stays on your computer.
- **A file that leaves is shown first.** Before a report, a HAR file, a recording
  or a pack is written, a screen shows what in it looks private (sign-in headers,
  tokens, card numbers, emails, phone numbers) and masks it. This is best effort:
  read the file before you send it.
- **Sensitive URL parameters are redacted before logging (best effort).**
  Redaction removes the values of query and fragment parameters whose names
  suggest secrets (token, secret, session, signature, auth, key, password,
  code, jwt…) and token-like path segments from URLs before they reach the log.
- **No remote code, and nothing evaluated from a string.** Everything that
  runs ships in the package. There is no remotely-hosted script and no
  remotely-fetched rule payload, and no file in the package uses `eval`, the
  `Function` constructor or the `AsyncFunction` constructor. The one feature
  that runs code you supply — **code responses** — goes through Chrome's User
  Scripts API, the route Chrome provides for exactly this: each rule's code is
  registered as a user script in Chrome's separate user-script world, which
  the page cannot read, and only after you turn on both "Allow code responses"
  in Settings and Chrome's own **Allow User Scripts** switch. The page side of
  SpliceTap never holds the code; it asks the user script for a run and gets
  back the response. It never fetches code from anywhere. Manifest V3 forbids
  remote code, but note that it did not stop
  the July 2026 ModHeader incident — the collector there shipped *inside* the
  reviewed bundle. Which is the point of this document: the check that matters
  is the one you can run yourself.

## How to verify this yourself

1. **Read the interceptor.** [`content/injected.js`](content/injected.js) is the
   file with the most access. Search it for `fetch(` — every call is either the
   saved original being invoked on your behalf, the pass-through for patch
   mode, or a call you sent again from the panel.
2. **Search for exfiltration.** `grep -rn "XMLHttpRequest\|fetch(\|sendBeacon\|WebSocket" content/ service_worker/ src/ popup/ options/ panel/ ui/ devtools/`
   should turn up nothing sending anywhere but your own API and the address you
   mapped. The background worker has one `fetch(`, in
   [`service_worker/workspace-messages.js`](service_worker/workspace-messages.js):
   it goes to the address of your own rule, and only for a tab that Chrome says is
   on the site you mapped.
3. **Check the packaged build matches this source.** The store package is built
   by [`scripts/package-extension.js`](scripts/package-extension.js), which
 copies only files `manifest.json` actually references — no bundler, no
   minifier, no transformation. What you read here is what ships.
4. **Watch it at runtime.** Open `chrome://net-export`, start a capture, use
   SpliceTap normally, and confirm no request goes anywhere you did not ask for.

5. **Check the one library.** [`vendor/yaml/`](vendor/yaml/) is the npm package
   `yaml`, unchanged, with its licence. It is loaded only to read a `.yaml` file
   that you bring in.

## What has not been done

Being straight about the limits, since a security claim without its caveats is
the pattern that keeps failing in this category:

- **No third-party security audit.** This is a free, solo-maintained project and
  a professional audit has not been paid for.
- **The MAIN-world interceptor shares a realm with the page.** That is inherent
  to how fetch/XHR patching works. The state channel between the extension and
  the interceptor is keyed by a per-page random nonce handed over before any
  page script can run, which removes trivial eavesdropping — but a determined
  same-realm adversary is a limitation of the technique, not something a nonce
  fully solves.
- **This project is new.** It has no track record yet. Judge it on the code.

Found something that contradicts any of this? Please
[open a security advisory](https://github.com/Nataraaj-Shanmugam/SpliceTap/security/advisories/new)
rather than a public issue.
