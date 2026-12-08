/**
 * SWS-2: the in-page rule editor, framed over the tab by content/overlay.js.
 *
 * The location's #fragment is a one-shot editor session token. The background
 * hands this page the session's payload — what to open — only if this is its
 * embed page, in the very tab the session was opened for, and only once. The
 * outcome goes back to that tab's overlay (top frame), which removes the
 * frame and says "Rule saved".
 *
 * Framed by anything else (a page that frames this resource itself, a stale
 * or replayed token) it claims nothing, shows nothing, and asks the overlay
 * to close.
 */

(function () {
    'use strict';

    const token = window.location.hash.replace(/^#/, '');
    // The token is only needed once; keep it out of the frame's history.
    try {
        window.history.replaceState(null, '', window.location.pathname);
    } catch (e) {
        // cosmetic
    }

    let tabId = null;

    function tellOverlay(message) {
        if (tabId === null) return Promise.resolve();
        return chrome.tabs.sendMessage(tabId, message, { frameId: 0 }).catch(() => {});
    }

    async function init() {
        let claimed = null;
        try {
            claimed = await chrome.runtime.sendMessage({ type: 'claimEditorSession', token });
        } catch (error) {
            claimed = null;
        }
        if (!claimed || !claimed.success) {
            // No session: nothing to open. When the overlay framed this, it
            // is waiting for the ready signal and falls back on its own.
            return;
        }
        tabId = claimed.tabId;
        const payload = claimed.payload || {};

        const editor = window.SpliceTapRuleEditor.create({
            // An extension page: the page under test cannot reach into this
            // document, so the root can be open.
            shadowMode: 'open',
            // PER-63: drafts stay keyed by the tab, as before.
            draftKey: tabId,
            onClose({ saved, rule }) {
                // SWS-2: the rule's name stays in this frame. Whether it was
                // saved switched off is not sensitive, and worth saying.
                tellOverlay({ type: 'closeRuleOverlay', saved: !!saved, off: !!saved && !!rule && rule.enabled === false });
            }
        });
        editor.open({
            rule: payload.mode === 'edit' ? payload.rule : null,
            prefillUrl: payload.prefillUrl,
            referenceBody: payload.referenceBody,
            // RD-1: opened from a capture, the user is looking at the rule:
            // Save switches it on. An explicit flag, not "a body came with
            // it": a capture without a readable body is still a capture.
            enableOnSave: payload.fromCapture === true
        });
        tellOverlay({ type: 'ruleOverlayReady' });
    }

    init();
})();
