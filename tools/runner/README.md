# SpliceTap in automated tests

A scenario that works by hand in the extension runs the same way in Playwright, from the same file. The page gets the extension's own script, so half answers, slow ones, streams and sockets behave as they do by hand.

```js
const { splice } = require('splicetap-playwright');

test('Expired card', async ({ page }) => {
    const s = await splice(page, 'checkout.splice.json', { scenario: 'Expired card' });
    await page.goto('https://qa.shop.in/cart');
    await page.getByRole('button', { name: 'Pay' }).click();
    await expect(page.getByRole('alert')).toContainText('expired');
    s.expectWatches();
});
```

Call `splice()` before the page is opened. It takes a page or a whole context.

| Option | What it does |
|---|---|
| `scenario` | a scenario of the file, by name. Without one, the rules that are on act |
| `environment` | an environment of the file, by name. Without one, the first |
| `values` | values for this run: `{ host: 'localhost:3000' }` |
| `allowCode` | `true` lets code in the file run in the page. Without it, a file with code is refused |

| What you get back | |
|---|---|
| `s.calls('/api/pay')` | the calls so far: what was sent, what came back, and the rule that answered |
| `s.rulesUsed()` | `{ used, unused }`, so a rule nobody needs any more shows |
| `s.expectWatches()` | fails, naming each check of the file that does not hold |
| `s.use('Another scenario')` | switches in the middle of a test; `null` is none |
| `s.notes()` | what was blocked, such as the site's service worker |
| `s.stop()` | everything off for the rest of the test |

## Check this page

```js
const { checkPage } = require('splicetap-playwright');

test('the orders page copes', async ({ page }) => {
    await checkPage(page, {
        reach: async (p) => { await p.goto('https://qa.shop.in/orders'); },
        states: ['500', 'offline', 'slow', 'empty'],
        failOn: ['text is gone', 'undefined']
    });
});
```

`reach` walks to the page. It is loaded once as it is and recorded; after that each call fails, is slow or comes back empty, answered from the recording, and nothing is sent to your server. `failOn: true` fails on any clue. The answer lists every case with its picture.

## Good to know

- Chromium only. Firefox and WebKit have not been tried.
- The site's service worker is blocked, and `s.notes()` says so.
- Each page has its own counters, so parallel tests do not disturb each other.
- A link to your own server is called by the test process. If the server is not running, the call fails and names the address.
- Rules on headers, query parameters, and block or redirect of images, scripts and pages go through Playwright's routing. `Cookie` cannot be changed there.
- The file says which SpliceTap it needs. An older helper refuses it.

## In this repository

The package is not published. `npm run bundle` keeps the page scripts it uses up to date; `npm pack` in this folder makes a file that can be installed.
