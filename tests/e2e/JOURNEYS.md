# User journeys and the browser tests that cover them

What a person can do with SpliceTap 0.2.0, and which end-to-end test proves it.
The list was written from the code before any of the tests in
`journeys-*.e2e.test.js`.

| | Journeys | Share |
|---|---|---|
| In the list | 320 | |
| Covered before | 166 | 51.9% |
| Covered now | 318 | 99.4% |

## How it is counted

- One row is one thing a person can do or rely on, with one outcome they would
  notice. Fields, buttons and wording that only serve one outcome share its row.
  Rows are not weighted.
- A row counts as covered only when a test runs the real extension in a real
  Chrome and checks what the person sees, or what the page or the server
  receives. Unit tests do not count.
- A test that swaps in a fake for the part the row is about (the background
  worker's answer, an importer, Chrome's permission question) does not count.
  Telling a popup opened in a tab which tab is active does: a popup opened from
  the toolbar is over that tab, and a test cannot press the toolbar button.
- A test cannot press a browser-level shortcut or an entry in Chrome's own
  right-click menu. Those tests start at the event Chrome sends for them, with
  the arguments it sends, and everything after that is real.
- "yes, bug" means that the journey is tested and the test shows a bug. The
  test is a Jest `test.failing`: it passes while the bug is there and goes red
  once the bug is fixed, which is the time to turn it into a plain `test`. No
  journey is marked so now; the five bugs found are fixed (see the end).
- `tests/journeys-map.test.js` checks this file: every test named here exists,
  no ID is used twice, and the totals above match the rows.

The last column names the file (`popup` is `popup.e2e.test.js`) and the start or
a part of the test's name.


## The list


### Install, updates and restarts (10 journeys, 7 covered before, 10 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| INS-01 | Load the extension from source: it starts without errors and answers a page's request | yes | yes | install: `a rule intercepts a real page request` |
| INS-02 | Install the packaged Web Store ZIP: it starts without errors and answers a page's request | yes | yes | install: `the packaged build installs and intercepts` |
| INS-03 | Installing opens no tab on its own | yes | yes | install: `installing does not open a page on its own` |
| INS-04 | Rules, settings and the on/off switch survive Chrome stopping the background worker | yes | yes | reliability: `interception, network rules, the log and state all survive it` |
| INS-05 | Rules stay, and still answer the page, after the browser is closed and opened again | no | yes | journeys-settings: `INS-05, INS-06: the rules are still there` |
| INS-06 | The log and the captured response bodies are gone after the browser is closed and opened again | no | yes | journeys-settings: `INS-05, INS-06: the rules are still there` |
| INS-07 | Rules saved by an older version load, answer the page and show in the popup | yes | yes | reliability: `legacy-shaped rules load, intercept, and show in the popup` |
| INS-08 | Data saved by a newer version is left alone, and the popup says why nothing applies | no | yes | journeys-settings: `INS-08: data from a newer version is not applied` |
| INS-09 | Reloading the extension under an open tab stops its old mocks without page errors | yes | yes | fix-interceptor: `the orphaned tab stops mocking and raises no errors` |
| INS-10 | The toolbar badge says nothing while on, OFF when switched off, REC while recording (the number is per tab since 0.2.0) | yes | yes | features: `badge is empty while on, OFF when switched off, REC while capturing` |

### Popup: header, tabs and footer (17 journeys, 7 covered before, 17 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| POP-01 | Switch SpliceTap off and on in the header; the open page gets the real response, then the mock | yes | yes | popup: `the master switch turns the extension off`<br>interception: `the master switch stops interception in an open page` |
| POP-02 | The header says how many rules are active | yes | yes | fix-popup: `PER-69: with rules but none enabled` |
| POP-03 | The header names the site the popup was opened on | no | yes | journeys-popup: `POP-03: the header names the site` |
| POP-04 | Move between Rules, Data and Settings with the mouse; the rule buttons show only on Rules | no | yes | journeys-popup: `POP-04: each tab shows its own pane` |
| POP-05 | Move between the tabs with the arrow keys | yes | yes | popup: `arrow keys move between tabs` |
| POP-06 | "This tab" line says how many requests were intercepted on this tab and how long ago | yes | yes | b2-ui: `counts what was intercepted on that tab and says how long ago` |
| POP-07 | The footer's "intercepts today" goes up as the page's requests are answered | no | yes | journeys-popup: `POP-07: "intercepts today" counts` |
| POP-08 | The "today" count starts again on a new day | no | yes | journeys-settings: `POP-08: a count from two days ago` |
| POP-09 | Refresh shows rules changed elsewhere | no | yes | journeys-popup: `%s shows a rule added elsewhere since the popup opened` |
| POP-10 | Ctrl+R refreshes the list | no | yes | journeys-popup: `%s shows a rule added elsewhere since the popup opened` |
| POP-11 | Ctrl+N opens the editor | yes | yes | deep-workflows: `Ctrl+N opens the editor` |
| POP-12 | Ctrl+F goes to the search box | yes | yes | deep-workflows: `Ctrl+F focuses search` |
| POP-13 | Ctrl+T checks every enabled rule | no | yes | journeys-popup: `POP-13: Ctrl+T checks the enabled rules` |
| POP-14 | Escape closes one thing at a time: message, open panel, search text, then the popup | no | yes | journeys-popup: `POP-14: Escape closes the message` |
| POP-15 | Messages can be dismissed and never block the button under them | yes | yes | fix-popup: `PER-81: Escape dismisses the toast first`<br>fix-popup: `PER-68: the click meant for a control under a toast reaches the control` |
| POP-16 | When Chrome withholds access to the current site, the popup says so and offers to grant it | no | yes | journeys-popup: `POP-16: when Chrome withholds the site` |
| POP-17 | On a tab that has not loaded, New rule still opens the editor beside it | no | yes | journeys-popup: `POP-17: on a tab that has not loaded` |

### Popup: the rule list (21 journeys, 15 covered before, 21 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| RUL-01 | With no rules, "Create a rule" opens the editor | yes | yes | fix-popup: `PER-61: "Create a rule" opens the editor` |
| RUL-02 | With no rules, "Record a real response" starts recording and shows the Data tab | yes | yes | fix-popup: `PER-61: the empty state offers to create a rule, record, and three ways to start` |
| RUL-03 | The list shows each rule in order with its name, type, method, URL and outcome | yes | yes | popup: `lists saved rules in order, with the count on the tab` |
| RUL-04 | Switch one rule off and on with the mouse; a rule that is off lets the request through | yes | yes | popup: `the rule checkbox disables and re-enables a rule`<br>interception: `a disabled rule passes through` |
| RUL-05 | Switch one rule off and on with the keyboard | no | yes | journeys-popup: `RUL-05: Space and Enter on a rule` |
| RUL-06 | New rule opens the editor beside the page you are on, with that site already filled in | no | yes | journeys-popup: `RUL-06: New rule opens the editor beside the page` |
| RUL-07 | New rule on a page that cannot show the editor opens it in a tab | yes | yes | deep-workflows: `Ctrl+N opens the editor` |
| RUL-08 | Edit a rule from its pencil, its name or anywhere on its row | no | yes | journeys-popup: `RUL-08: a rule opens in the editor from %s` |
| RUL-09 | Duplicate a rule: the copy is switched off and has its own identity | yes | yes | popup: `duplicate adds a disabled copy with its own identity` |
| RUL-10 | Delete a rule, then undo it | yes | yes | popup: `delete removes the rule, and Undo restores it unchanged` |
| RUL-11 | Move a rule up or down, which changes which rule answers | yes | yes | popup: `move up/down reorders rules` |
| RUL-12 | Move a rule to the top | yes | yes | fix-popup: `PER-59: "Move to top" puts a rule first` |
| RUL-13 | Check one rule: valid, or invalid with the reason | yes | yes | fix-popup: `PER-55: an invalid rule is reported as Invalid with the reason`<br>deep-workflows: `Check marks a rule valid` |
| RUL-14 | Check every enabled rule with the button, and read the summary | no | yes | journeys-popup: `RUL-14: the check button counts` |
| RUL-15 | Switch every rule off, then on, with one button | yes | yes | deep-workflows: `toggle-all disables every rule` |
| RUL-16 | Search the list | yes | yes | popup: `search filters the list` |
| RUL-17 | Clear the search and get the whole list back | no | yes | journeys-popup: `RUL-17: clearing the search` |
| RUL-18 | A rule's row counts its hits as the page's requests match | yes | yes | features: `hit counts accumulate on the rule`<br>fix-popup: `hits are the evidence` |
| RUL-19 | A rule an earlier rule always beats says "Shadowed by" that rule | yes | yes | b2-ui: `with the real background: a broad rule above a narrow one puts the chip on the narrow one` |
| RUL-20 | A rule Chrome refused is marked "Not applied" on its row | yes | yes | popup: `a rule Chrome refused is flagged on its own row` |
| RUL-21 | Rows mark rules that reach all requests, change the request body or run code | no | yes | journeys-popup: `RUL-21: rows say which rules` |

### Popup: groups (8 journeys, 0 covered before, 8 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| GRP-01 | Create a group | no | yes | journeys-popup: `GRP-01: create a group` |
| GRP-02 | An empty or repeated group name is refused with a reason | no | yes | journeys-popup: `GRP-02: an empty name` |
| GRP-03 | Rename a group | no | yes | journeys-popup: `GRP-03: rename a group` |
| GRP-04 | Move a rule into a group, and out again | no | yes | journeys-popup: `GRP-04: move a rule into a group` |
| GRP-05 | Switch a group off: its rules stop on the page; on: they apply again | no | yes | journeys-popup: `GRP-05: switching a group off`<br>journeys-popup: `GRP-05, GRP-07: with one rule in the group` |
| GRP-06 | Show only one group's rules, or only ungrouped ones | no | yes | journeys-popup: `GRP-06: show one group` |
| GRP-07 | Delete a group and keep its rules | no | yes | journeys-popup: `GRP-07: deleting a group keeps its rules`<br>journeys-popup: `GRP-05, GRP-07: with one rule in the group` |
| GRP-08 | Delete a group together with its rules | no | yes | journeys-popup: `GRP-08: deleting a group with its rules` |

### Rule history (5 journeys, 1 covered before, 5 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| HIS-01 | See a rule's earlier versions from its row | no | yes | journeys-popup: `HIS-01, HIS-02: a rule` |
| HIS-02 | Restore an earlier version from the popup; the page gets the old answer again | no | yes | journeys-popup: `HIS-01, HIS-02: a rule` |
| HIS-03 | See and restore an earlier version inside the editor | yes | yes | b3-editor: `PER-65 / BUG-2: Versions lists the stored earlier version` |
| HIS-04 | A rule never changed says it has no earlier versions | no | yes | journeys-popup: `HIS-04: a rule that was never changed` |
| HIS-05 | Only the last five versions are kept | no | yes | journeys-popup: `HIS-05: after seven changes` |

### Capture (10 journeys, 5 covered before, 10 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| CAP-01 | Switch recording on and off: real responses are recorded only while it is on | yes | yes | features: `capture records real responses only while armed` |
| CAP-02 | The list shows each captured call and offers Patch only for a JSON object | yes | yes | fix-popup: `PER-82 / PER-19: capture buttons name their request` |
| CAP-03 | Turn a captured response into a mock that serves the same body | yes | yes | deep-workflows: `capture a real response in the popup, turn it into a mock` |
| CAP-04 | Turn a captured response into a patch: add a change, save, and the page gets the real body with it | no | yes | journeys-data: `CAP-04: a captured response becomes a patch` |
| CAP-05 | The captured response is shown beside the form while the rule is written | yes | yes | b2-ui: `%s: opens the editor in the side panel with the rule and the captured body` |
| CAP-06 | A rule made from a capture stays off until Save, and Save switches it on | yes | yes | rt-ui: `Save from a capture hand-off enables the rule` |
| CAP-07 | Clear the captured responses | no | yes | journeys-data: `CAP-07: Clear removes the captured responses`<br>journeys-data: `CAP-07: with nothing captured` |
| CAP-08 | Only the newest 25 responses are kept | no | yes | journeys-data: `CAP-08: only the newest 25` |
| CAP-09 | Responses over 100 KB and ones that are not text are not recorded | no | yes | journeys-data: `CAP-09: a response over 100 KB` |
| CAP-10 | Secret values in a captured URL are hidden | no | yes | journeys-data: `CAP-10: secret values` |

### Backup (14 journeys, 9 covered before, 14 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| BAK-01 | Export the rules as JSON | yes | yes | journeys-data: `BAK-03: an export carries groups`<br>fix-popup: `PER-62: an export carries no runtime fields` |
| BAK-02 | Import an exported file and get the same rules | yes | yes | journeys-data: `BAK-03: an export carries groups` |
| BAK-03 | Export and import carry groups, their on/off state and which rules are in them | no | yes | journeys-data: `BAK-03: an export carries groups` |
| BAK-04 | Exporting with no rules says there is nothing to export | no | yes | journeys-data: `BAK-04: exporting with no rules` |
| BAK-05 | What comes in lands beside the existing rules, switched off, in a folder of its own, and one Undo takes it out | yes | yes | deep-workflows: `what comes in is off, in a folder of its own` |
| BAK-06 | What is here already is named as such and not brought in twice | yes | yes | journeys-data: `IMP-10: a rule that cannot work is skipped` |
| BAK-07 | Bringing in a file never replaces or removes a rule of yours | yes | yes | deep-workflows: `what comes in is off, in a folder of its own` |
| BAK-08 | Invalid rules are skipped with the reason and the rest are imported | yes | yes | journeys-data: `IMP-10: a rule that cannot work is skipped` |
| BAK-09 | Text that is not JSON is refused with a message | yes | yes | journeys-data: `BAK-10: importing nothing` |
| BAK-10 | Importing an empty box, or JSON with no rules in it, says so | no | yes | journeys-data: `BAK-10: importing nothing` |
| BAK-11 | Import a file from version 1 | yes | yes | deep-workflows: `a v1 rule file (no type, no mode) imports and works` |
| BAK-12 | The Data tab shows how much is stored | no | yes | journeys-data: `BAK-12: the Data tab says how much` |
| BAK-13 | Delete everything: rules, settings, log and captures | yes | yes | popup: `Reset deletes everything` |
| BAK-14 | Cancel "Delete everything" and lose nothing | no | yes | journeys-data: `BAK-14: Cancel on "Delete everything"` |

### Import from other tools (9 journeys, 2 covered before, 9 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| IMP-01 | Convert a Requestly export; the converted rules work on real requests | yes | yes | deep-workflows: `a Requestly export converts on import` |
| IMP-02 | What a Requestly export cannot carry over is listed with the reason | yes | yes | journeys-data: `IMP-05: a Resource Override export`<br>journeys-data: `IMP-10: a rule that cannot work is skipped` |
| IMP-03 | Requestly groups come in as groups, on or off as they were | no | yes | journeys-data: `IMP-03: Requestly groups` |
| IMP-04 | Convert a ModHeader profile; its headers reach the server | no | yes | journeys-data: `IMP-04: a ModHeader profile` |
| IMP-05 | Convert a Resource Override export; its redirect and file rules answer the page | no | yes | journeys-data: `IMP-05: a Resource Override export` |
| IMP-06 | Convert a Charles rewrite set; its header reaches the server | no | yes | journeys-data: `IMP-06: a Charles rewrite set` |
| IMP-07 | Convert a Charles Map Remote; the request goes to the mapped host | no | yes | journeys-data: `IMP-07: a Charles Map Remote` |
| IMP-08 | Convert a Charles Block List; the request is blocked | no | yes | journeys-data: `IMP-08: a Charles Block List` |
| IMP-09 | XML that is not a Charles export, or is cut short, is refused with a message | no | yes | journeys-data: `IMP-09: XML from something else` |

### Settings (16 journeys, 7 covered before, 14 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| SET-01 | Pick the light or dark theme; it is kept | yes | yes | popup: `theme choice persists across popup openings` |
| SET-02 | The auto theme follows the system | yes | yes | deep-workflows: `the "auto" theme follows the system preference` |
| SET-03 | Switch shaky network on every site on in Settings with a failure rate, and off again | no | yes | journeys-settings: `SET-03, SET-05: shaky network on every site at 100%` |
| SET-04 | A failure rate outside 1 to 100 is not accepted | no | yes | journeys-settings: `SET-04: a failure rate of 0` |
| SET-05 | The toolbar shows SHAKY while shaky network is on for every site | no | yes | journeys-settings: `SET-03, SET-05: shaky network on every site at 100%` |
| SET-06 | Switch on the log for header, query and all-request rules, and see such a rule in the log | no | yes | journeys-settings: `SET-06: switched on in Settings` |
| SET-07 | Say no to Chrome's permission question: the switch goes back off and says why | no | no |  |
| SET-08 | Switching that log off gives Chrome's permission back | no | no |  |
| SET-09 | If the permission is taken away later, the switch shows off and says why | no | yes | journeys-settings: `SET-09: with the setting on` |
| SET-10 | Allow code responses, with a warning while they are on | yes | yes | feat-ui: `switching on sends allowCodeResponses:true and shows a one-line warning` |
| SET-11 | If Chrome's "Allow User Scripts" is off, Settings says so | yes | yes | sws4-code-responses: `before the user allows user scripts: passed through, with the way to turn it on` |
| SET-12 | The button beside that note opens SpliceTap's page in chrome://extensions | no | yes | journeys-settings: `SET-12: the button beside the note` |
| SET-13 | Debug mode writes to the page's console, and stops when switched off | no | yes | journeys-settings: `SET-13: debug mode writes` |
| SET-14 | See the version | yes | yes | rel8-support: `shows the manifest version` |
| SET-15 | Copy diagnostics, with nothing private in them | yes | yes | rel8-support: `Copy diagnostics copies redacted JSON` |
| SET-16 | Report a bug through a link with nothing private in it | yes | yes | rel8-support: `Report a bug is a safe external link` |

### Shortcuts, right-click menu and the editor tab (9 journeys, 1 covered before, 9 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| SHO-01 | Chrome assigns both shortcuts on install | yes | yes | deep-workflows: `both browser-level shortcuts are actually assigned by Chrome` |
| SHO-02 | The on/off shortcut switches SpliceTap off and on for the open page | no | yes | journeys-settings: `SHO-02: the on/off shortcut` |
| SHO-03 | The new-rule shortcut opens the editor beside the page, with the site filled in | no | yes | journeys-settings: `SHO-03: the new-rule shortcut` |
| SHO-04 | The new-rule shortcut works on a tab that has not loaded too | no | yes | journeys-settings: `SHO-04: the new-rule shortcut works on a tab` |
| SHO-05 | "New SpliceTap rule for this site" opens the editor beside the page, with the site filled in | no | yes | journeys-settings: `SHO-05: the menu entry` |
| SHO-06 | The same menu entry works on a tab that has not loaded | no | yes | journeys-settings: `SHO-06, SHO-09: the menu entry` |
| SHO-07 | In the editor tab, saving a rule says so, and New rule starts another | no | yes | journeys-settings: `SHO-07: in the editor tab` |
| SHO-08 | The editor tab says so when the rule to edit no longer exists | no | yes | journeys-settings: `SHO-08: the editor tab says so` |
| SHO-09 | "Close this tab" closes the editor tab | no | yes | journeys-settings: `SHO-06, SHO-09: the menu entry` |

### Rule editor (30 journeys, 26 covered before, 30 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| EDT-01 | The editor opens ready to type the rule's name | yes | yes | editors: `a new-rule editor opens with focus on the name field` |
| EDT-02 | Create a mock and the page gets it | yes | yes | editors: `creates a mock rule that then intercepts a real request` |
| EDT-03 | Create a block rule | yes | yes | editors: `creates a %s rule` |
| EDT-04 | Create a delay rule | yes | yes | editors: `creates a %s rule` |
| EDT-05 | Create a redirect rule | yes | yes | editors: `creates a %s rule` |
| EDT-06 | Create a header rule from name and value rows | yes | yes | b3-editor: `PER-64: a headers rule built from rows with real typing and a real Save` |
| EDT-07 | Create a query-parameter rule | yes | yes | editors: `creates a %s rule` |
| EDT-08 | Create a request-body rule that changes what the server gets | yes | yes | feat-editor: `a rule made in the editor changes the request the page sends` |
| EDT-09 | Create a patch rule, with a status of its own | yes | yes | b2-editor: `F8: a status override is saved in patch mode only` |
| EDT-10 | Create a code rule that answers the page | yes | yes | feat-editor: `a code rule made in the editor answers a real request once code responses are on` |
| EDT-11 | Edit a rule without losing anything the form does not show | yes | yes | editors: `an edit keeps the rule's identity, history and fields the form does not show` |
| EDT-12 | A missing name or a wrong value is marked on its field and nothing is saved | yes | yes | fix-editor: `PER-77: a failed save marks each invalid field` |
| EDT-13 | Switch a header list to JSON and back | yes | yes | b3-editor: `PER-64: the JSON toggle shows the same data` |
| EDT-14 | Add conditions: page domains, a value in the body, and which calls | yes | yes | b2-editor: `F7 + PER-66: page domains, a payload filter and a call filter are saved` |
| EDT-15 | Choose which kinds of request a rule reaches | yes | yes | b2-editor: `F7: resource types on a headers rule are saved` |
| EDT-16 | Put a rule in a group | yes | yes | b3-editor: `B3-GROUPS: with the real background a grouped rule is stored with its groupId` |
| EDT-17 | Try a URL: the editor says whether the rule would handle it | yes | yes | b2-editor: `F10: with the real background, a matching and a non-matching URL are told apart` |
| EDT-18 | Try a URL names an earlier rule that would answer first | yes | yes | b2-editor: `PER-59: with the real background, an earlier rule that also matches is named` |
| EDT-19 | A rule that would answer a whole site needs a second Save | yes | yes | b3-editor: `PER-61: a whole-site mock is held with a warning` |
| EDT-20 | Cancel closes without saving | yes | yes | editors: `Cancel closes without saving` |
| EDT-21 | Escape with unsaved changes asks first | yes | yes | editors: `Escape with unsaved changes asks first` |
| EDT-22 | A click outside the form with unsaved changes asks first | no | yes | journeys-editor: `EDT-22: a click outside the form asks`<br>journeys-editor: `EDT-22: with nothing changed` |
| EDT-23 | Unsaved work is offered back after the page reloads | yes | yes | b2-editor: `PER-63: with the real background, a draft survives a reload and is offered back` |
| EDT-24 | A rule deleted elsewhere is not brought back by saving an old edit | yes | yes | editors: `a rule deleted elsewhere is not resurrected` |
| EDT-25 | The first-time tip shows until it is dismissed, and then never again | no | yes | journeys-editor: `EDT-25: the first-time tip` |
| EDT-26 | After Save the page says "Rule saved" | yes | yes | fix-editor: `PER-61: saving says so in the panel` |
| EDT-27 | Saving a rule switched off says that it is not intercepting | yes | yes | rt-ui: `the saved toast says when the rule was saved switched off` |
| EDT-28 | While the editor is open, Tab goes round inside it, and the page beside it scrolls as always | no | yes | journeys-editor: `EDT-28: Tab goes round` |
| EDT-29 | A template fills the form and keeps the name already typed | yes | yes | editors: `a template fills the form without overwriting a typed name` |
| EDT-30 | Picking a second template leaves nothing behind from the first | no | yes | journeys-editor: `EDT-30: CORS Unblock, then Custom User-Agent`<br>journeys-editor: `EDT-30: GraphQL Mock, then Patch Response` |

### Templates: each does what its label says (11 journeys, 7 covered before, 11 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| TPL-01 | GraphQL Mock | yes | yes | deep-rule-types: `GraphQL Mock answers the getUsers operation` |
| TPL-02 | Patch Response | yes | yes | deep-rule-types: `Patch Response nulls `data` on a real response` |
| TPL-03 | Block Request | yes | yes | deep-rule-types: `Block Request fails an /api/ call` |
| TPL-04 | Slow Request | yes | yes | deep-rule-types: `Slow Request holds an /api/ call for about 2 seconds` |
| TPL-05 | Redirect to localhost | yes | yes | deep-rule-types: `Redirect to localhost sends a cross-host absolute /api/ call` |
| TPL-06 | CORS Unblock | yes | yes | deep-rule-types: `CORS Unblock lets a page call a localhost API on a port` |
| TPL-07 | Custom User-Agent | yes | yes | deep-rule-types: `Custom User-Agent reaches a localhost API on a port` |
| TPL-08 | User-Agent: iPhone (Safari) | no | yes | journeys-editor: `%s: the template "%s"` |
| TPL-09 | User-Agent: Android (Chrome) | no | yes | journeys-editor: `%s: the template "%s"` |
| TPL-10 | User-Agent: Googlebot | no | yes | journeys-editor: `%s: the template "%s"` |
| TPL-11 | Modify request body (JSON patch) | no | yes | journeys-editor: `TPL-11: the template` |

### What the page gets: mock rules (17 journeys, 17 covered before, 17 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| MOC-01 | fetch gets the mock and the server is never asked | yes | yes | interception: `fetch: a mock answers without the request reaching the server` |
| MOC-02 | XMLHttpRequest gets the mock and the server is never asked | yes | yes | interception: `xhr: a mock answers without the request reaching the server` |
| MOC-03 | The page sees the status and reason you set | yes | yes | interception: `the mocked status code and its reason phrase both reach the page` |
| MOC-04 | The page sees the headers you set | yes | yes | deep-mocking: `custom response headers reach the page` |
| MOC-05 | JSON, a list, plain text and an empty body all arrive as written | yes | yes | deep-mocking: `an object, an array, a string and an empty body each come back as written` |
| MOC-06 | A mock can answer late | yes | yes | deep-mocking: `a mock response delay is honoured over fetch and XHR` |
| MOC-07 | All 14 placeholders are filled in | yes | yes | deep-mocking: `every documented placeholder expands to the documented shape` |
| MOC-08 | An API on another site is mocked without CORS set up there | yes | yes | deep-matching: `mocks a cross-origin API the server never enabled CORS for` |
| MOC-09 | A server-sent event stream is mocked | yes | yes | b3-interceptor: `mock from SSE text` |
| MOC-10 | A mocked redirect is followed as the browser would | yes | yes | b3-interceptor: `every redirect status, to a URL a mock answers` |
| MOC-11 | A page cancelling a slow mock gets the browser's own cancel error | yes | yes | deep-mocking: `aborting a delayed fetch mock rejects with AbortError` |
| MOC-12 | Patch: the real JSON arrives with only your fields changed | yes | yes | deep-mocking: `patch mode produces exactly the README example` |
| MOC-13 | Patch: the status is replaced and the real body kept | yes | yes | b2-interceptor: `fetch and XHR receive the override status and reason phrase` |
| MOC-14 | Patch: a response that is not JSON arrives untouched | yes | yes | deep-mocking: `patch mode passes a non-JSON response through untouched` |
| MOC-15 | Code: your function's answer reaches the page | yes | yes | feat-interceptor: `returning {status: 201, headers, body}` |
| MOC-16 | Code that fails lets the real response through and logs why | yes | yes | feat-interceptor: `code that throws: the request goes to the network` |
| MOC-17 | Code does not run while it is off in Settings | yes | yes | feat-interceptor: `off in Settings: the request goes to the network` |

### What the page gets: block, delay and redirect (10 journeys, 9 covered before, 10 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| BDR-01 | Block: fetch and XMLHttpRequest fail as if offline | yes | yes | interception: `block: fetch rejects and nothing reaches the server`<br>interception: `block: xhr errors and nothing reaches the server` |
| BDR-02 | Block, all requests: an image or script does not load | yes | yes | feat-network: `a block rule stops an <img> loading` |
| BDR-03 | Block, all requests: a page or frame does not open | no | yes | journeys-page: `BDR-03: a page blocked for all requests`<br>journeys-page: `BDR-03: so is a frame` |
| BDR-04 | Block, all requests: beacons, WebSockets and event streams are stopped | yes | yes | b2-network: `an appliesTo:"all" block stops sendBeacon, WebSocket and EventSource` |
| BDR-05 | Delay: the real response arrives after the wait | yes | yes | deep-rule-types: `delay: holds the request, then the real response arrives` |
| BDR-06 | Delay: an event stream opens after the wait | yes | yes | b3-interceptor: `delay: CONNECTING until delayMs` |
| BDR-07 | Redirect: the page gets the other address's response | yes | yes | interception: `redirect: fetch is served from the destination`<br>interception: `redirect: xhr is served from the destination` |
| BDR-08 | Redirect: $1 to $9 carry over parts of the URL | yes | yes | deep-rule-types: `redirect: regex capture groups $1 and $2 are substituted` |
| BDR-09 | Redirect: a POST keeps its method, body and headers | yes | yes | deep-rule-types: `redirect: a POST keeps its method, body and headers` |
| BDR-10 | Redirect, all requests: a script or a page comes from the other address | yes | yes | feat-network: `a redirect rule sends a <script src> to its destination`<br>feat-network: `a redirect rule sends a main_frame navigation` |

### What the server and the page get: headers, query and request body (11 journeys, 11 covered before, 11 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| HQB-01 | Set and remove request headers | yes | yes | deep-rule-types: `headers: set and remove request headers` |
| HQB-02 | Set and remove response headers | yes | yes | deep-rule-types: `headers: set and remove response headers` |
| HQB-03 | Append to a response header | yes | yes | b2-network: `two rules appending to one response header both land` |
| HQB-04 | Header rules reach page loads when Pages is ticked | yes | yes | b2-network: `a headers rule limited to "document" sets its header on a page navigation` |
| HQB-05 | Add, replace and remove query parameters | yes | yes | deep-rule-types: `query params: add, replace an existing value, and remove` |
| HQB-06 | Remove the whole query | yes | yes | b2-network: `removeAll alone drops the whole query` |
| HQB-07 | Replace the request body | yes | yes | feat-interceptor: `static, fetch: the server receives the new body` |
| HQB-08 | Merge fields into a JSON request body | yes | yes | feat-interceptor: `patch, fetch and XHR: the server receives the merged JSON` |
| HQB-09 | A body that is not JSON is sent unchanged, and the log says why | yes | yes | feat-interceptor: `patch: FormData is sent unchanged` |
| HQB-10 | A mock or redirect sees the changed body | yes | yes | feat-interceptor: `a redirect sends the modified body` |
| HQB-11 | Shaky network fails about the share of requests you set, and stops when off | yes | yes | deep-rule-types: `chaos mode at 50% fails roughly half of requests` |

### Which requests a rule matches (13 journeys, 13 covered before, 13 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| MAT-01 | Wildcard patterns match the whole URL | yes | yes | deep-matching: `wildcard is an anchored full match` |
| MAT-02 | Plain text matches anywhere in the URL | yes | yes | deep-matching: `a pattern without * or slashes is a substring match` |
| MAT-03 | /regex/ patterns | yes | yes | deep-matching: `a /regex/ pattern matches as a regular expression` |
| MAT-04 | Upper and lower case, and non-English letters | yes | yes | deep-matching: `matching is case-insensitive`<br>rt-matching: `RB-2: a mock written as the address bar shows the URL` |
| MAT-05 | Relative and full URLs match the same rule | yes | yes | fix-interceptor: `PER-8: host-scoped and full-URL patterns match every call style` |
| MAT-06 | Method | yes | yes | deep-matching: `a specific method matches only that method` |
| MAT-07 | Request headers | yes | yes | deep-matching: `header condition: name case-insensitive, value by substring` |
| MAT-08 | GraphQL operation name | yes | yes | deep-matching: `GraphQL operationName matches over fetch` |
| MAT-09 | Page domain | yes | yes | b2-interceptor: `a rule runs only on pages of its domains, subdomains included` |
| MAT-10 | Kind of request | yes | yes | b2-network: `an all-request block limited to "image" blocks the <img>` |
| MAT-11 | A value inside the JSON request body | yes | yes | b2-interceptor: `fetch and XHR are matched on a value in the JSON body` |
| MAT-12 | Only the first calls, only later calls, or every nth call | yes | yes | b2-interceptor: `fail once, then succeed`<br>b2-interceptor: `every:2 gives real, mock, real, mock`<br>b2-interceptor: `after:1 on a request-body rule` |
| MAT-13 | The first enabled rule that matches answers | yes | yes | deep-matching: `the first enabled matching rule wins; a disabled one is skipped` |

### DevTools panel (15 journeys, 11 covered before, 15 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| DEV-01 | The panel appears in Chrome's DevTools and lists only the inspected tab's requests | no | yes | journeys-page: `DEV-01: DevTools gets a SpliceTap panel` |
| DEV-02 | Intercepted requests are listed as they happen | yes | yes | devtools: `lists intercepted requests as they happen` |
| DEV-03 | Rows say how each request ended: redirected to, delayed for, failed by shaky network | yes | yes | fix-panel-2: `a redirect reads` |
| DEV-04 | Filter by text and by rule type | yes | yes | devtools: `filters by text and by rule type` |
| DEV-05 | Click a URL to see its query | no | yes | journeys-page: `DEV-05: a row hides the query` |
| DEV-06 | Dismiss one row | yes | yes | fix-editor: `PER-80: dismissing a row moves focus` |
| DEV-07 | Pause and resume | yes | yes | devtools: `Pause stops the list updating until resumed` |
| DEV-08 | Clear the list | yes | yes | devtools: `Clear empties the log` |
| DEV-09 | The four totals match what happened on the page | no | yes | journeys-page: `DEV-09: the four totals` |
| DEV-10 | Open a row's rule in the editor | yes | yes | b2-ui: `the rule name is a button that opens options.html` |
| DEV-11 | Switch a row's rule off and on | yes | yes | b2-ui: `Disable rule turns the rule off, says so, and offers Enable rule` |
| DEV-12 | A rule that is already off is not offered "Disable rule" | no | yes | journeys-page: `DEV-12: a rule that is already off` |
| DEV-13 | See a captured response in its row | yes | yes | b2-ui: `View response is offered only for a URL that was captured` |
| DEV-14 | Export the log as a HAR file, with captured bodies | yes | yes | feat-ui: `downloads splicetap-YYYYMMDD-HHMMSS.har` |
| DEV-15 | Exporting an empty log says there is nothing to export | yes | yes | feat-ui: `an empty log downloads nothing and says so` |

### Pages, frames and many rules (10 journeys, 8 covered before, 10 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| REL-01 | Requests made inside frames, same site and other site | yes | yes | reliability: `intercepts inside same-origin and cross-origin iframes` |
| REL-02 | Requests made inside blank, srcdoc, blob and data frames | yes | yes | fix-interceptor: `PER-20: srcdoc and page-created about:blank frames`<br>fix-interceptor: `PER-20: blob: and data: frames are intercepted` |
| REL-03 | A page with a strict Content-Security-Policy | yes | yes | reliability: `intercepts on a page whose CSP forbids every script` |
| REL-04 | A saved rule applies in every open tab without a reload | yes | yes | reliability: `a rule saved once applies in every open tab` |
| REL-05 | Requests a page makes while it is still loading are answered | yes | yes | b3-interceptor: `an inline <head> script's fetch, XHR and EventSource at load get the mocks` |
| REL-06 | A page Chrome loaded in advance uses the current rules | yes | yes | fix-interceptor: `PER-35: a prerendered page activated after a rule change` |
| REL-07 | 300 mocks and 40 network rules at once | yes | yes | reliability: `handles 300 mock rules and 40 network rules` |
| REL-08 | On a page run by a service worker, the page's own calls are still mocked | no | yes | journeys-page: `REL-08: on a page run by a service worker` |
| REL-09 | Documented limit: a mock or delay does not touch scripts, styles or images | yes | yes | parity-limits: `a mock that matches a <script>, stylesheet and image leaves their real bodies alone` |
| REL-10 | Documented limit: a call from a web worker is not mocked, but header rules reach it | no | yes | journeys-page: `REL-10: a call from a web worker` |

### Safety (5 journeys, 5 covered before, 5 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| SEC-01 | A page cannot read your rules or add its own | yes | yes | features: `a page script cannot read the rule set`<br>features: `a page script cannot inject rules by forging the channel` |
| SEC-02 | A page cannot see into the editor or hear what is typed there | yes | yes | fix-editor: `PER-61: saving says so in the panel`<br>fix-editor: `PER-63: the draft is not kept anywhere the page can read` |
| SEC-03 | A page cannot write into the log | yes | yes | features: `a page script cannot write rows into the interception log` |
| SEC-04 | Secret values in URLs are hidden in the log | yes | yes | features: `sensitive query values are redacted before they are logged` |
| SEC-05 | HTML in a rule's name or URL is shown as text | yes | yes | devtools: `a hostile rule name and URL are shown as text everywhere` |

### Accessibility (5 journeys, 5 covered before, 5 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| ACC-01 | The popup passes WCAG A and AA checks in both themes | yes | yes | popup: `Rules tab has no WCAG A/AA violations`<br>popup: `dark theme has no WCAG A/AA violations` |
| ACC-02 | The editor passes WCAG A and AA checks in both themes, for every rule type | yes | yes | editors: `the editor has no WCAG A/AA violations` |
| ACC-03 | The DevTools panel passes WCAG A and AA checks in both themes | yes | yes | devtools: `has no WCAG A/AA violations` |
| ACC-04 | The popup works at 400% zoom | yes | yes | fix-popup: `PER-72: at 400% zoom` |
| ACC-05 | Switches and chips stay visible in Windows high contrast | yes | yes | fix-popup: `PER-74: rule switches differ on vs off in forced colours` |

## The 35 features of 0.2.0

The number after a journey is its feature in the plan. "Before" is no for all of
them: none existed.

### The first minutes, and the popup (6 journeys, 0 covered before, 6 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| NEW-01 | From nothing to a changed answer on the practice page, in four clicks (1) | no | yes | plan-popup: `from nothing to a changed answer on the practice page` |
| NEW-02 | The setup check names what stops SpliceTap here, with the button that puts it right (1) | no | yes | plan-popup: `a site it is kept from says so in red` |
| NEW-03 | In Chrome itself the setup check finds what is really so (1) | no | yes | plan-manager: `in Chrome itself the setup check finds what is really so` |
| NEW-04 | The popup says what is not real in this tab, undoes it, and switches the scenario (8, 19, 25) | no | yes | plan-popup: `what is not real here, one press to undo it` |
| NEW-05 | Chrome's own side panel opens on a click, follows the tab in front, and lets go when closed (21) | no | yes | plan-popup: `it opens on a click, follows the tab` |
| NEW-06 | What was Chaos mode asks once whether to stay on this site only; a strip offers to shake the mocks too (14) | no | yes | plan-popup: `the old Chaos mode asks once` |

### The side panel (12 journeys, 0 covered before, 12 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| PAN-01 | Any call into "the same answer from now on" in one press; undo it, or keep it as a rule (2, 8) | no | yes | plan-panel: `a call becomes the same answer in one press` |
| PAN-02 | Ten picked calls into ten rules, with no sign-in header in one (2) | no | yes | plan-panel: `ten picked calls make ten rules` |
| PAN-03 | See why a rule did nothing, and put it right from there (3) | no | yes | plan-panel: `why it was not changed, and the change that puts it right` |
| PAN-04 | Record a visit, stop, name it, and see the same data with the API gone (4) | no | yes | plan-panel: `record, stop, name, and the page shows the same data` |
| PAN-05 | Break a call from its menu, and compare what the page got with the real answer (13) | no | yes | plan-panel: `broken from the menu` |
| PAN-06 | Pause a request, edit it, send it, or send it twice at once; closing the panel lets the rest go (20) | no | yes | plan-panel: `a paused request, edited, sent; twice at once` |
| PAN-07 | Send a finished call again, changed, and see what differs (20) | no | yes | plan-panel: `a finished call sent again` |
| PAN-08 | "Exactly once" waits, and a second call is a cross with the time between them (24) | no | yes | plan-panel: `"exactly once" waits` |
| PAN-09 | Ask the real server for what the mocks answer; take one field, ignore another (26) | no | yes | plan-panel: `mocks against the real server` |
| PAN-10 | Load the page once without SpliceTap; never act on this site; take it back (35) | no | yes | plan-panel: `one load without SpliceTap, then never on this site` |
| PAN-11 | Use the panel by keyboard at 320 px, light and dark | no | yes | plan-panel: `works by keyboard at 320 px` |
| PAN-12 | Nothing of any answer is left once the panel is closed | no | yes | plan-panel: `no copy of any answer is kept` |

### What acts in which tab (12 journeys, 0 covered before, 12 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| TAB-01 | Two tabs of one address show two answers; closing one takes its rules with it (8) | no | yes | plan-tabs: `two tabs of one address show two answers` |
| TAB-02 | "For the next use only" changes one call of ten sent at once (8) | no | yes | plan-tabs: `"next use only" changes exactly 1 of 10 calls` |
| TAB-03 | A scenario switches every tab; an answer clicked in one tab stays there (9, 19) | no | yes | plan-tabs: `a scenario switches every tab` |
| TAB-04 | Fast switching never mixes two scenarios (19) | no | yes | plan-tabs: `50 fast switches on a polling page` |
| TAB-05 | Each tab has its own number of answers that were not real (25) | no | yes | plan-tabs: `each tab has its own number` |
| TAB-06 | Reload without SpliceTap gives Chrome's own functions back, in this tab, for one load (35) | no | yes | plan-tabs: `reload without SpliceTap` |
| TAB-07 | A site on the Never list is left alone, headers too (35) | no | yes | plan-tabs: `never here: nothing acts on that site` |
| TAB-08 | A held call and two tabs' setups outlive the background worker (8, 20) | no | yes | plan-tabs: `a held call and two tabs` |
| TAB-09 | A page with a strict policy shows the answers of a server on this computer (30) | no | yes | plan-tabs: `a strict page gets the answers of a server on this computer` |
| TAB-10 | Shaky network never touches another site or a mock (14) | no | yes | plan-tabs: `another site is never touched` |
| TAB-11 | Conditions with is, contains, starts with and exists act the same in Chrome's network layer as in the page (6) | no | yes | plan-tabs: `Chrome judges the table as the page does` |
| TAB-12 | On a site with its own service worker, "just for now" says what it does not reach; windows the tab opens can get the same (8) | no | yes | plan-form: `on a site with its own service worker` |

### Answers and files (6 journeys, 0 covered before, 6 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| ANS-01 | A 20 MB file as an answer reaches the page whole (16) | no | yes | plan-tabs: `a 20 MB file has the same SHA-256` |
| ANS-02 | A 3.2 MB answer saves and is served; one kept ready answers a synchronous call (34) | no | yes | plan-tabs: `a 3.2 MB answer saves` |
| ANS-03 | Each kind of rule and answer of the 100-row table gives what its row says (5, 7, 10 to 13, 15, 17, 18, 28) | no | yes | plan-table: `%s` |
| ANS-04 | Each failure of the menu looks to the page as the real one does (13) | no | yes | plan-form: `each failure looks to fetch and XHR as the real one does` |
| ANS-05 | Seeded data is the same on every load, and in Node (10) | no | yes | plan-form: `seeded data is the same in Chrome as in Node` |
| ANS-06 | A page gets partial GraphQL data with an error, as Apollo and urql ask for it, in a batch too (12) | no | yes | plan-form: `as Apollo and urql send it` |

### Live connections and recordings (5 journeys, 0 covered before, 5 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| LIV-01 | Off for a site, its WebSocket is Chrome's own; on, only after a reload, and only there (15) | no | yes | plan-live: `off for this site: WebSocket is Chrome's own` |
| LIV-02 | A script plays 50 messages at their times (15) | no | yes | plan-live: `a script: 50 messages keep their times` |
| LIV-03 | See both ways, send one by hand, close with a code (15) | no | yes | plan-live: `a panel sees both ways, sends one by hand` |
| LIV-04 | A stream broken half way fails the reader; EventSource gets its script (15) | no | yes | plan-live: `a stream broken half way makes the reader throw` |
| LIV-05 | Record 20 calls, stop the API, reload: the same page, also after Chrome restarts (4) | no | yes | plan-live: `record 20 calls, stop the API, reload` |

### Check this page (10 journeys, 0 covered before, 10 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| CHK-01 | Weak screens are pointed at, good ones mostly are not (23) | no | yes | plan-check: `at least 8 of 10 weak screens say Look here` |
| CHK-02 | Not one write reaches the server while a page is checked (23) | no | yes | plan-check: `not one write from load 2 on` |
| CHK-03 | A page that tries again is pictured with its message, not its spinner (23) | no | yes | plan-check: `a page that tries again three times` |
| CHK-04 | Pages with nothing to check, or that change by themselves, say so (23) | no | yes | plan-check: `pages with nothing to check` |
| CHK-05 | Stop, or close its window: no rule stays, and the tab works (23) | no | yes | plan-check: `stopped, or its window closed` |
| CHK-06 | Chrome stops the worker during a run: it goes on at the next case (23) | no | yes | plan-check: `Chrome stops the worker during a run` |
| CHK-07 | From the first card, through the marks, to the saved report (23) | no | yes | plan-report: `the check screen, from its first card to the saved file` |
| CHK-08 | A long page is pictured a screen at a time, six at most (23) | no | yes | plan-check: `a long page: a picture a screen` |
| CHK-09 | A state behind a click is reached by hand, and its write never leaves (23) | no | yes | plan-check: `a state behind a click, by hand` |
| CHK-10 | With another tab in front the check waits, and keeps no picture of something else (23) | no | yes | plan-check: `covered: it waits` |

### Bug reports (2 journeys, 0 covered before, 2 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| REP-01 | Save what happened, with the token hidden; a second person opens the file and sees the same page (27) | no | yes | plan-report: `with the last 50 calls kept` |
| REP-02 | Without the calls kept, the report names what is missing and fills up when it is done again (27) | no | yes | plan-report: `without it: what is missing is named` |

### The manager (12 journeys, 0 covered before, 12 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| MGR-01 | Search 1,000 rules at once; switch 200 off and put them back in order (22) | no | yes | plan-manager: `1,000 rules filter in under 100 ms` |
| MGR-02 | Edit a rule beside the list, and move one by keyboard (22) | no | yes | plan-manager: `a rule is edited beside the list` |
| MGR-03 | Everything deleted by mistake comes back from a backup (22) | no | yes | plan-manager: `everything deleted by mistake comes back` |
| MGR-04 | Make an environment, and the same rule follows it (9) | no | yes | plan-manager: `an environment made in the manager fills a rule` |
| MGR-05 | Bring in an OpenAPI file in YAML; the same file twice changes nothing (18, 32) | no | yes | plan-manager: `a YAML description through the worker` |
| MGR-06 | Bring in a 50 MB HAR: its hosts are listed, and the page never stops (32) | no | yes | plan-manager: `a 50 MB HAR lists its hosts` |
| MGR-07 | A 3 MB answer comes in as a file, and its size shows (34) | no | yes | plan-manager: `a 3 MB answer comes in as a file` |
| MGR-08 | Open a newer version of a pack: new, changed, gone, and my own change kept (29) | no | yes | plan-manager: `a newer version of a pack updates in place` |
| MGR-09 | Send rules out as a Playwright test, with private data masked (28, 31) | no | yes | plan-manager: `rules go out as a Playwright test` |
| MGR-10 | Every section reads well, light and dark, at 320 px too | no | yes | plan-manager: `every section, light and dark` |
| MGR-11 | A pack linked to a file: saved twice it is the same to the byte; changed by someone else, it says so (29) | no | yes | plan-manager: `a pack linked to a file` |
| MGR-12 | A folder removed by mistake comes back with its rules (22) | no | yes | plan-manager: `a folder removed by mistake comes back` |

### The rule form, and coming from an earlier version (5 journeys, 0 covered before, 5 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| FRM-01 | Make a simple mock on a small screen without scrolling; find text in the body by keyboard (5) | no | yes | plan-form: `a simple mock is made and saved at 800 px` |
| FRM-02 | Drop a file on the form, and the page gets it (16) | no | yes | plan-form: `a file dropped on the form is what the page gets` |
| FRM-03 | A rule changed elsewhere while it was open says so; change an answer for one scenario only (19, 22) | no | yes | plan-form: `changed elsewhere while open` |
| UPG-01 | Every rule of 0.0.1 and of 0.1.0 is there after the update, and does the same; a backup is made (33, 34) | no | yes | plan-upgrade: `every rule is there and does the same` |
| UPG-02 | A file of this version opened in 0.1.0: simple mocks work, the rest is refused by name (33) | no | yes | plan-upgrade: `a file of this version, opened in 0.1.0` |

### DevTools (4 journeys, 0 covered before, 4 now)

| ID | Journey | Before | Now | Test |
|---|---|---|---|---|
| DVT-01 | The page's calls, one into a mock in one press, still there after a reload (2) | no | yes | plan-devtools: `a call shows, becomes a mock in one press` |
| DVT-02 | A worker's call shows too, from Chrome's own list (2) | no | yes | plan-devtools: `a worker's call comes from Chrome's own list` |
| DVT-03 | The log of changed requests is one press away, by keyboard too (2) | no | yes | plan-devtools: `the log is one press away` |
| DVT-04 | The panel works inside the real DevTools (2) | no | yes | plan-devtools: `in the real DevTools, the panel shows` |

## Not covered

- **SET-07:** Chrome asks its permission question in its own window, which a test can neither see nor answer. `feat-ui` checks what the switch does after a "no" that the test supplies.
- **SET-08:** Giving the permission back needs it to have been granted through that same question first. On the copy the tests use, the permission comes with the install and Chrome will not take it back.

DEV-01 runs on current Chrome only: Chrome 120 gives a test no way into DevTools.

## Bugs these tests found

None of them lost rules or data. The steps, and the line numbers, are for 0.1.0
as it was before the fix; each bug ends with what changed.

### Bug 1: yesterday's count was still called "today" (medium)

1. Use SpliceTap until the popup's footer says "7 intercepts today".
2. Come back two days later and open the popup before any rule has answered a
   request.

Expected "0 intercepts today". The footer still says "7 intercepts today", and
so does "Intercepted today" in the DevTools panel. The count only starts again
when the next request is logged (`service_worker/background.js:971`,
`_applyStatsIncrement`), and nothing checks its age when it is read
(`service_worker/background.js:925`, `popup/popup.js:2434`). It also restarts 24
hours after the last restart, not at midnight.

**Fixed:** the count belongs to one calendar day in the user's time zone.
`_startNewDay` in `service_worker/background.js` restarts it at 0 whenever it
was started on another day, and runs before the popup or the panel is given the
number as well as before a request is counted.

### Bug 2: a second template kept parts of the first (medium)

1. New rule, pick the template "CORS Unblock", then pick "Custom User-Agent".
2. Save.

Expected a rule that sets the User-Agent only. The rule also adds the three CORS
response headers from the first template. In the same way "GraphQL Mock" and then
"Patch Response" leaves the operation name `getUsers` in the rule, so the patch
never applies and nothing says why. `src/rule-editor.js:1665` (`applyTemplate`)
writes only the fields that the new template names and clears none.

**Fixed:** `applyTemplate` in `src/rule-editor.js` remembers what each field
held before a template filled it, and puts that back before it applies the next
one. What you typed in fields the template did not touch stays. A restored draft
remembers it too.

### Bug 3: "Disable rule" for a rule that was already off (low)

1. Let a rule answer a request, then switch the rule off in the popup.
2. Open the DevTools panel and look at that request's row.

Expected "Enable rule". The button says "Disable rule", and pressing it changes
nothing. The panel only remembers what it switched off itself
(`devtools/panel.js:75`, used at line 428).

**Fixed:** the background names the rules that are switched off with the totals
the panel already asks for every three seconds (`getRuleStats`), and the button
goes by that. A change made in the popup or an editor shows in the open panel
too.

### Bug 4: "0 captured" and its Clear button never went away (low)

1. Open the popup's Data tab with nothing captured.

The code hides that row when there is nothing to clear (`popup/popup.js:2858`),
but `.set-row { display: flex }` (`popup/popup.css:432`) outranks the `hidden`
attribute, and no `[hidden]` rule puts it back as other elements have.

**Fixed:** `.set-row[hidden]` is now `display: none` in `popup/popup.css`. The
same slip showed "Also delete its 0 rules" when deleting an empty group;
`.check-row[hidden]` fixes that. After Clear, focus moves to the recording
switch, because the button that had it is gone.

### Bug 5: "its 1 rule are paused" (low)

1. Put one rule in a group and switch the group off, or press Delete on it.

The messages read "its 1 rule are paused" (`popup/popup.js:668`; "its 1 rule
apply again" one line up) and "Its 1 rule stay, ungrouped." (`popup/popup.js:795`).

**Fixed:** the messages in `popup/popup.js` agree with the count: "its 1 rule is
paused", "applies again", "stays, ungrouped". So do the ones for deleting the
rules along with the group.
