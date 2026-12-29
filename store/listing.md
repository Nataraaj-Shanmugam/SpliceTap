# Store texts (draft)

For the Chrome Web Store and, later, the Edge store. **Not uploaded.** The listing
changes only with the release that has these features, and only on the owner's word.

**Summary (132 characters at most)**

See, change and check the API calls of any page: mock, break, slow, record and play back. No proxy, no backend, no account.

**Description**

Pick a call from the list, and your page gets the same answer from now on. Or a
500, or nothing for eight seconds, or the real answer with one field changed. No
proxy, no backend change, no build step.

- See every call of the page in the side panel, and change one in one press
- Find out why a rule did nothing, and fix it from there
- Break a call in twenty ways: refused, slow, cut off, empty, the wrong shape
- Pause a call, edit it, send it again
- Record a visit and play it back with the server gone
- Switch between situations: "Payment fails", "Expired card", "500 orders"
- Use the same rules on local, QA and staging
- Link a live site to the server on your own computer
- Check this page: it is loaded with each of its calls failed, slow and empty, with a picture of each
- Report a bug in one file, private data masked
- Bring in HAR, cURL, OpenAPI, Postman, Requestly, ModHeader and Charles; send out Playwright, Cypress and MSW

**Privacy part**

No backend, no account, no telemetry. No requests to us or to anyone you did not
choose. SpliceTap contacts only your own API and any address you mapped, when your
page makes a call or you press a button such as Test. If you link a site to your
own server, SpliceTap's background worker sends that site's matching calls to the
address you mapped, with their bodies and headers, including any sign-in token.
Cookies are not sent. It contacts no other address for this, and stops when you
switch the link off.

**Why each permission** (the store's form asks one by one)

| Permission | Text |
|---|---|
| storage | Keeps your rules and settings on your device. |
| unlimitedStorage | Recordings, files and pictures of page checks can be larger than 10 MB. |
| contextMenus | One entry in the right-click menu: a new rule for this site. |
| declarativeNetRequestWithHostAccess | Header, query and block rules that act in Chrome's network layer. |
| userScripts | Runs the JavaScript the user wrote as an answer. Off until the user turns it on. |
| alarms | Ends a rule at the time the user gave it, and makes one backup a day. |
| sidePanel | The side panel with the calls of the page. |
| scripting | Switches WebSocket rules on for the sites the user picks, and marks a tab for "Reload without SpliceTap". |
| webRequest (optional) | Shows in the log which header and query rules applied. Asked for only when switched on. |
| Host access | The user's own app can be on any address. It can be limited in Chrome's settings. |

**Single purpose**

See, change and check the API calls of the page you are developing or testing.
