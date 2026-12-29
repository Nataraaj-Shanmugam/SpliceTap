# Where SpliceTap has been tested

No browser is named here without a run. "Whole suite" is every unit and browser
test in this repository; "smoke" installs the packaged extension, changes a call
and checks the tabs.

| Browser | Version | System | Date | Tests | Result |
|---|---|---|---|---|---|
| Chrome 120, the oldest supported | 120.0.6099.109 | Ubuntu 26.04 | 29 Dec 2026 | Whole suite | Passed |
| Chrome, current | 159.0.8154.112 | Ubuntu 26.04 | 29 Dec 2026 | Whole suite | Passed |
| Microsoft Edge, current | 159.0.4402.55 | Ubuntu 26.04 | 29 Dec 2026 | Whole suite | Passed |
| Brave, current | 159.1.101.68 | Ubuntu 26.04 | 29 Dec 2026 | Smoke | Passed |

What no run has covered: Windows and Mac, Edge's own store, a screen reader (see
[accessibility.md](accessibility.md)), and Firefox and Safari, which are not
supported.

Where a browser has no side panel, SpliceTap opens the same page in a tab.
