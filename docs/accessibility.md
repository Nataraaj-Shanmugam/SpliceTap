# Screen reader script

Five tasks, run before each release with NVDA on Windows (Chrome) and VoiceOver on
a Mac (Chrome). The automatic checks (axe, keyboard, 320 px, dark and light) run in
CI; this is for what they cannot hear. A task fails when the person has to look at
the screen, or when something happens and nothing is said.

**Not run yet.** The first run belongs in the table at the end.

Setup: install SpliceTap, open the practice page (`docs/practice.html` on any local
server), and turn the screen reader on.

## 1. Find a call
1. Open the popup from the toolbar. Hear: SpliceTap, and how much of this page is real.
2. Press "See the calls on this page". Hear: the panel's name.
3. Press "Load again" on the page. Move to the list "Calls". Hear: method, path, status and time of each call.
4. Search for `orders`. Hear: the list has changed.

## 2. Make a mock
1. On the orders call, press "Mock". Hear: "The page gets this same answer from now on", and Undo.
2. Find "Just for now, in this tab". Press "Keep". Hear: it was kept as a rule.
3. On the profile call, open "More for", choose "Change the real answer". Hear: the form's title and the first field.
4. Change the name, save. Hear: saved. Focus is back on the button that opened the form.

## 3. Switch scenario
1. In the manager (⋯, "All rules and settings"), open Scenarios, make "Payment fails" with one rule.
2. In the panel, open "Scenario: None", move with the arrow keys, choose it. Hear: it is on, and which.
3. Hear on the page's tag, or in the panel's first line, that answers are not real.

## 4. Read a check
1. Tools, "Check this page". Hear: what will happen, and how many loads.
2. Start it. Hear: progress now and then, not every second.
3. When it ends, move through the results. Hear for each picture: the call, how it was broken, and the hints.
4. Mark one "Bad" and one "Good". Hear: the mark, and that focus moved to the next.

## 5. Bring in a file
1. The manager, "Bring in", choose a file. Hear: what it was recognised as, and how many rules.
2. Move through the table. Hear for each row: name, what it does, new or changed, and anything in red as words.
3. Press "Bring in what is ticked". Hear: how many came in, that they are off, and Undo.

## Runs

| Date | Version | Screen reader and browser | Who | Tasks passed | Notes |
|---|---|---|---|---|---|
| none yet | | | | | |
