# Chrome Web Store assets

Generated from the real extension by `node scripts/store-assets.js` (headless
Chrome for Testing via the e2e harness, deviceScaleFactor 1). Rerun it after a
UI change; the files below are overwritten. **The pictures here are still those of
0.1.0:** run it before the release of 0.2.0, which adds `screenshot-2-panel.png` in
place of `screenshot-2-editor.png`. The texts are drafted in [listing.md](listing.md).

| File | Size | Shows |
|---|---|---|
| `screenshot-1-popup.png` | 1280 x 800 | The popup's rule list: seven realistic rules, a group, rule-type chips |
| `screenshot-2-editor.png` | 1280 x 800 | The rule editor opened over a demo page |
| `screenshot-3-devtools.png` | 1280 x 800 | The DevTools panel listing intercepted requests (mock, delay, block, request body) |
| `promo-tile-440x280.png` | 440 x 280 | Small promo tile |

All are 24-bit RGB PNGs (no alpha), as the store requires. The store icon is
`assets/icons/icon-128.png`: 96 x 96 artwork centred in 128 x 128 with a 16 px
transparent margin.

The popup is a fixed-width column, so screenshot 1 places the real popup
(rendered at 2x) on a 1280 x 800 stage; screenshots 2 and 3 are captured
directly. The localhost port shown in screenshot 3 varies per run.
