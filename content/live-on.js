/**
 * SpliceTap: "Live connections" is on for this site (feature 15).
 *
 * Registered by the background (chrome.scripting) for those sites only, in
 * the same isolated world as the relay, which passes the word to the page's
 * script before the page's own code runs. On every other site WebSocket is
 * Chrome's own.
 */
(function () {
    'use strict';
    window.__spliceTapLive = true;
    if (typeof window.__spliceTapStartLive === 'function') window.__spliceTapStartLive();
})();
