/**
 * SpliceTap in-page editor host.
 *
 * Opens the rule editor over the user's current tab when the popup (or the
 * context menu, or the keyboard shortcut) asks for it:
 *
 *   { type: 'openRuleOverlay', token }
 *
 * SWS-2 (fifth pass): the editor used to run here, in a closed shadow root on
 * the page. The page could still find its text with window.find() and hear
 * every keystroke typed into it, and anything this script could ask of the
 * background — save any rule, read all of them — a compromised page's
 * renderer could ask too (SWS-5). The editor is now an extension page,
 * options/embed.html, framed over the tab from a closed shadow root here.
 * Its document is on the extension's origin and in its own process: the page
 * can neither read it nor listen to it. What it opens with comes from the
 * background, under a one-shot editor session (`token`) bound to this tab; it
 * saves as an extension page.
 *
 * This file only frames it, waits for it to say it is up (or gives up and
 * says so, so the caller can open the editor in a tab), and takes it down
 * when it reports that it closed. Runs in the ISOLATED content-script world,
 * top frame only (see manifest).
 */
(function () {
    'use strict';

    if (window.__SPLICETAP_OVERLAY_INITIALIZED__) return;
    window.__SPLICETAP_OVERLAY_INITIALIZED__ = true;

    const FRAME_HOST_ID = 'splicetap-rule-overlay-frame';
    const READY_TIMEOUT_MS = 4000;
    let frameHost = null;     // held here, not looked up by id: the page could plant that id
    let pendingOpen = null;   // { sendResponse, timer } until the frame says it is up
    let previousFocus = null;

    // PER-61 / AX-8: after Save the editor just vanished: no sign it worked,
    // nothing announced. A brief confirmation now stays up for a few seconds.
    // It lives in its own CLOSED shadow root (like the editor, S-1: the page
    // cannot read it), and holds a live region so a screen reader says it.
    const TOAST_HOST_ID = 'splicetap-toast-host';
    const TOAST_MS = 5000;
    let toastTimer = null;
    let toastHost = null; // held here, not looked up by id: the page could plant that id

    const TOAST_CSS = `
        :host { all: initial; direction: ltr; }
        .live {
            position: fixed; right: 16px; bottom: 16px; left: 16px;
            display: flex; justify-content: flex-end;
            z-index: 2147483647;
            pointer-events: none; /* never in the way of the page */
            font: 14px/1.4 -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
        }
        .toast {
            max-width: 360px;
            padding: 10px 14px;
            border-radius: 10px;
            background: #111a27; color: #e7eefb;
            border: 1px solid rgba(148, 163, 184, 0.25);
            box-shadow: 0 6px 20px rgba(0, 0, 0, 0.4);
            overflow-wrap: anywhere;
        }
        .mark { color: #6ee7a0; font-weight: 700; margin-right: 6px; }
        @media (prefers-reduced-motion: no-preference) {
            .toast { animation: fade 0.18s ease-out; }
            @keyframes fade { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
        }
        @media (forced-colors: active) { .toast { border-color: CanvasText; } }
    `;

    // RD-7: while the editor is up the page behind it must not scroll (wheel,
    // touch, keys). Lock the root element's overflow, give back the width the
    // scrollbar took so nothing jumps, and restore the page's own inline
    // values (value and priority) and scroll position exactly on close.
    let scrollLock = null;

    function lockPageScroll() {
        if (scrollLock) return;
        const root = document.documentElement;
        const style = root.style;
        const scrollbar = Math.max(0, window.innerWidth - root.clientWidth);
        scrollLock = {
            x: window.scrollX,
            y: window.scrollY,
            overflowX: [style.getPropertyValue('overflow-x'), style.getPropertyPriority('overflow-x')],
            overflowY: [style.getPropertyValue('overflow-y'), style.getPropertyPriority('overflow-y')],
            paddingRight: [style.getPropertyValue('padding-right'), style.getPropertyPriority('padding-right')]
        };
        if (scrollbar > 0) {
            const current = parseFloat(window.getComputedStyle(root).paddingRight) || 0;
            style.setProperty('padding-right', (current + scrollbar) + 'px', 'important');
        }
        style.setProperty('overflow', 'hidden', 'important');
    }

    function unlockPageScroll() {
        if (!scrollLock) return;
        const { x, y, overflowX, overflowY, paddingRight } = scrollLock;
        scrollLock = null;
        const style = document.documentElement.style;
        style.removeProperty('overflow'); // the shorthand we set; the page's longhands follow
        for (const [name, [value, priority]] of [['overflow-x', overflowX], ['overflow-y', overflowY], ['padding-right', paddingRight]]) {
            if (value) style.setProperty(name, value, priority);
            else style.removeProperty(name);
        }
        if (window.scrollX !== x || window.scrollY !== y) window.scrollTo(x, y);
    }

    function removeToast() {
        clearTimeout(toastTimer);
        toastTimer = null;
        if (toastHost && toastHost.parentNode) toastHost.parentNode.removeChild(toastHost);
        toastHost = null;
    }

    function showSavedToast(off) {
        removeToast();

        const host = document.createElement('div');
        host.id = TOAST_HOST_ID;
        const root = host.attachShadow({ mode: 'closed' });

        const style = document.createElement('style');
        style.textContent = TOAST_CSS;
        root.appendChild(style);

        // The live region has to exist (empty) before its text does, or most
        // screen readers treat the text as part of the page and say nothing.
        const live = document.createElement('div');
        live.className = 'live';
        live.setAttribute('role', 'status');
        live.setAttribute('aria-live', 'polite');
        live.setAttribute('aria-atomic', 'true');
        root.appendChild(live);
        document.documentElement.appendChild(host);
        toastHost = host;

        setTimeout(() => {
            const toast = document.createElement('div');
            toast.className = 'toast';
            const mark = document.createElement('span');
            mark.className = 'mark';
            mark.setAttribute('aria-hidden', 'true');
            mark.textContent = '✓';
            toast.appendChild(mark);
            // SWS-2: no rule name — this toast is on the page, which can read it.
            toast.append(off ? 'Rule saved, but switched off: it is not intercepting anything' : 'Rule saved');
            live.appendChild(toast);
        }, 60);

        toastTimer = setTimeout(removeToast, TOAST_MS);
    }

    // How long a closed editor frame stays (hidden) before it is removed. It
    // closes on a keydown (Escape) or a click; the matching keyup or mouseup
    // is still on its way to the frame, and a frame removed under an input
    // event in flight can leave the browser waiting on it.
    const REMOVE_DELAY_MS = 250;

    function removeFrame({ deferred = false } = {}) {
        const host = frameHost;
        frameHost = null;
        if (document.body && 'inert' in document.body) document.body.inert = false;
        unlockPageScroll();
        try {
            window.focus();
        } catch (e) {
            // a nicety
        }
        if (previousFocus && typeof previousFocus.focus === 'function') {
            try {
                previousFocus.focus({ preventScroll: true });
            } catch (e) {
                // gone; nothing to restore
            }
        }
        previousFocus = null;
        if (!host) return;
        const detach = () => { if (host.parentNode) host.parentNode.removeChild(host); };
        if (deferred) {
            host.style.setProperty('display', 'none', 'important');
            setTimeout(detach, REMOVE_DELAY_MS);
        } else {
            detach();
        }
    }

    function settleOpen(response) {
        if (!pendingOpen) return;
        clearTimeout(pendingOpen.timer);
        const { sendResponse } = pendingOpen;
        pendingOpen = null;
        try {
            sendResponse(response);
        } catch (e) {
            // the asker went away (the popup closes itself)
        }
    }

    function openFrame(token, sendResponse) {
        removeToast();
        removeFrame();
        settleOpen({ success: false, error: 'superseded' });

        const host = document.createElement('div');
        host.id = FRAME_HOST_ID;
        const root = host.attachShadow({ mode: 'closed' });
        const style = document.createElement('style');
        style.textContent = ':host { all: initial; } iframe { position: fixed; inset: 0; width: 100vw; height: 100vh; ' +
            'border: 0; margin: 0; padding: 0; z-index: 2147483647; background: transparent; color-scheme: normal; }';
        root.appendChild(style);

        const frame = document.createElement('iframe');
        frame.setAttribute('title', 'SpliceTap rule editor');
        frame.setAttribute('allowtransparency', 'true');
        frame.src = chrome.runtime.getURL('options/embed.html') + '#' + encodeURIComponent(token);
        root.appendChild(frame);

        previousFocus = document.activeElement;
        document.documentElement.appendChild(host);
        frameHost = host;
        // The page underneath is out of reach while the dialog is up.
        if (document.body && 'inert' in document.body) document.body.inert = true;
        lockPageScroll();
        frame.addEventListener('load', () => {
            try {
                frame.focus();
            } catch (e) {
                // focus is a nicety
            }
        });

        pendingOpen = {
            sendResponse,
            timer: setTimeout(() => {
                // The frame never came up (a page that blocks it, a lost
                // session): take it down and let the caller open a tab.
                removeFrame();
                settleOpen({ success: false, error: 'the editor frame did not load on this page' });
            }, READY_TIMEOUT_MS)
        };
    }

    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
        if (!request || typeof request.type !== 'string') return false;

        if (request.type === 'openRuleOverlay') {
            if (typeof request.token !== 'string' || !request.token) {
                sendResponse({ success: false, error: 'no editor session' });
                return false;
            }
            openFrame(request.token, sendResponse);
            return true; // answered when the frame is up, or has given up
        }

        // From the framed editor (an extension page), never from the page.
        if (request.type === 'ruleOverlayReady') {
            settleOpen({ success: true });
            return false;
        }
        if (request.type === 'closeRuleOverlay') {
            settleOpen({ success: false, error: 'closed' });
            removeFrame({ deferred: true });
            if (request.saved) showSavedToast(request.off === true);
            return false;
        }
        return false;
    });
})();
