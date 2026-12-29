/**
 * SpliceTap: the menu of ways a call can go wrong (feature 13).
 *
 * One list, used by the call list, the rule form, shaky network, held calls
 * and "Check this page". Each entry is a preset that writes an ordinary
 * `response` (docs/format/splicetap-3.md), so what it does can be read and
 * changed afterwards. `good` says what a good screen does with it.
 *
 * UMD: a script in extension pages and the relay, CommonJS in tests, ESM by
 * side effect in the background.
 */
(function (global) {
    'use strict';

    const JSON_TYPE = { 'Content-Type': 'application/json' };
    const refused = (statusCode, statusText, body, headers) => ({
        mode: 'static', statusCode, statusText, headers: Object.assign({}, JSON_TYPE, headers), body, delay: 0,
        // The text too: Chrome's storage sorts the names inside an object.
        ...(typeof body === 'object' ? { bodyText: JSON.stringify(body) } : null)
    });
    // No answer at all: the rest is what every rule's answer has to have.
    const silent = (kind) => ({ mode: 'static', statusCode: 200, headers: {}, body: '', delay: 0, fault: { kind } });
    const patched = (ops) => ({ mode: 'patch', patch: {}, ops, delay: 0 });

    const FAULTS = [
        // Refused
        { id: '400', group: 'Refused', label: '400, fields are wrong', good: 'Marks each wrong field and keeps what was typed.', make: () => refused(400, 'Bad Request', { message: 'Some fields are not right', errors: [{ field: 'email', message: 'Not a valid email address' }, { field: 'amount', message: 'Must be more than 0' }] }) },
        { id: '401', group: 'Refused', label: '401, signed out', good: 'Asks to sign in again and comes back to this screen.', make: () => refused(401, 'Unauthorized', { message: 'Your session has ended' }) },
        { id: '403', group: 'Refused', label: '403, not allowed', good: 'Says you do not have access, and who can give it.', make: () => refused(403, 'Forbidden', { message: 'You do not have access to this' }) },
        { id: '404', group: 'Refused', label: '404, not found', good: 'Says it was not found and offers a way on.', make: () => refused(404, 'Not Found', { message: 'Not found' }) },
        { id: '409', group: 'Refused', label: '409, changed by someone else', good: 'Says it changed meanwhile and offers to reload.', make: () => refused(409, 'Conflict', { message: 'This was changed by someone else' }) },
        { id: '422', group: 'Refused', label: '422, cannot be processed', good: 'Shows the reason beside the field.', make: () => refused(422, 'Unprocessable Entity', { message: 'This cannot be processed', errors: [{ field: 'date', message: 'Must be in the future' }] }) },
        { id: '429', group: 'Refused', label: '429, too many requests', good: 'Waits and tries again, and says so.', make: () => refused(429, 'Too Many Requests', { message: 'Too many requests, try again in 30 seconds' }, { 'Retry-After': '30' }) },
        { id: '500', group: 'Refused', label: '500, server error', good: 'Says something went wrong and offers to try again.', make: () => refused(500, 'Internal Server Error', { message: 'Internal server error' }) },
        { id: '503', group: 'Refused', label: '503, not available', good: 'Says it is down for a while; the rest of the screen works.', make: () => refused(503, 'Service Unavailable', { message: 'Service unavailable' }) },
        // Lost
        { id: 'offline', group: 'Lost', label: 'No connection', good: 'Says there is no connection and keeps your work.', make: () => silent('offline') },
        { id: 'never', group: 'Lost', label: 'Never answers', good: 'Gives up after a while and says so.', make: () => silent('never') },
        { id: 'half', group: 'Lost', label: 'Drops after half the answer', good: 'Shows an error, not half a list.', make: () => ({ mode: 'patch', patch: {}, fault: { kind: 'half' } }) },
        // Slow
        { id: 'slow', group: 'Slow', label: 'Slow, 8 seconds', good: 'Shows that it is loading, within a second.', make: (options) => ({ mode: 'patch', patch: {}, delay: (options && options.ms) || 8000 }) },
        { id: 'trickle', group: 'Slow', label: 'Trickles in', good: 'Shows that it is loading until all of it is there.', make: (options) => ({ mode: 'patch', patch: {}, fault: { kind: 'trickle', ms: (options && options.ms) || 8000 } }) },
        // Wrong
        { id: 'emptyBody', group: 'Wrong', label: 'Empty body', good: 'Shows an error, not a blank screen.', make: () => ({ mode: 'static', statusCode: 200, statusText: 'OK', headers: Object.assign({}, JSON_TYPE), body: '', delay: 0 }) },
        { id: 'brokenJson', group: 'Wrong', label: 'Broken JSON', good: 'Shows an error, not a blank screen.', make: () => ({ mode: 'static', statusCode: 200, statusText: 'OK', headers: Object.assign({}, JSON_TYPE), body: '{"items": [{"id": 1, "name": "Fir', delay: 0 }) },
        { id: 'html', group: 'Wrong', label: 'HTML instead of JSON', good: 'Shows an error, not the HTML.', make: () => ({ mode: 'static', statusCode: 200, statusText: 'OK', headers: { 'Content-Type': 'text/html; charset=utf-8' }, body: '<!doctype html><html><head><title>Sign in</title></head><body><h1>Sign in to continue</h1></body></html>', delay: 0 }) },
        { id: 'missingField', group: 'Wrong', label: 'A field is missing', good: 'Shows the rest, with no "undefined".', field: true, make: (options) => patched([{ op: 'remove', path: (options && options.path) || '$first' }]) },
        { id: 'nullField', group: 'Wrong', label: 'A field is null', good: 'Shows the rest, with no "null".', field: true, make: (options) => patched([{ op: 'null', path: (options && options.path) || '$first' }]) },
        { id: 'wrongType', group: 'Wrong', label: 'A field has another type', good: 'Shows the rest, with no "NaN".', field: true, make: (options) => patched([{ op: 'type', path: (options && options.path) || '$first' }]) },
        // Empty
        { id: 'empty', group: 'Empty', label: 'Empty lists', good: 'Says there is nothing yet, and what to do next.', list: true, make: (options) => patched([options && options.path ? { op: 'emptyLists', path: options.path } : { op: 'emptyLists' }]) },
        { id: '204', group: 'Empty', label: '204, no content', good: 'Says there is nothing yet, and what to do next.', make: () => ({ mode: 'static', statusCode: 204, statusText: 'No Content', headers: {}, body: '', delay: 0 }) },
        // GraphQL (feature 12)
        { id: 'gqlErrors', group: 'GraphQL', graphql: true, label: 'Errors with status 200', good: 'Shows the error although the status is 200.', make: () => Object.assign(refused(200, 'OK', ''), { graphql: { data: null, errors: [{ message: 'Something went wrong', path: [], extensions: { code: 'INTERNAL_SERVER_ERROR' } }] } }) },
        { id: 'gqlNull', group: 'GraphQL', graphql: true, label: 'One field is null, with an error', good: 'Shows the rest and says one part is missing.', field: true, make: (options) => Object.assign(patched([{ op: 'null', path: (options && options.path) || 'data.$first' }]), { patch: { errors: [{ message: 'This part could not be loaded', extensions: { code: 'INTERNAL_SERVER_ERROR' } }] } }) },
        { id: 'gqlAuth', group: 'GraphQL', graphql: true, label: 'Not authorised, with status 200', good: 'Asks to sign in again.', make: () => Object.assign(refused(200, 'OK', ''), { graphql: { data: null, errors: [{ message: 'Not authorised', extensions: { code: 'UNAUTHENTICATED' } }] } }) }
    ];
    const byId = Object.create(null);
    FAULTS.forEach((fault) => { byId[fault.id] = fault; });

    function find(id) {
        return byId[id] || null;
    }

    /**
     * The `response` for a menu entry. `options`: { path, ms, sent }. "Did the
     * server get it?" is `sent`: 'lost' sends the request and throws its answer
     * away.
     */
    function makeResponse(id, options) {
        const fault = find(id);
        if (!fault) return null;
        const response = fault.make(options || {});
        if (options && options.sent === 'lost') response.sent = 'lost';
        return response;
    }

    /** Is this answer already a failure or a wait (shaky network leaves it alone)? */
    function failsOrWaits(rule) {
        if (!rule) return false;
        const type = rule.type || 'mock';
        if (type === 'block' || type === 'delay') return true;
        if (rule.also && rule.also.wait) return true;
        const r = rule.response;
        if (type !== 'mock' || !r) return false;
        return !!r.fault || r.delay > 0 || (r.mode !== 'patch' && r.statusCode >= 400) || r.patchStatus >= 400;
    }

    // Feature 14: shaky network's presets.
    const SHAKY_PRESETS = [
        { id: 'patchy', label: 'Patchy mobile', percent: 20, mix: ['offline', 'slow', 'trickle', 'half'] },
        { id: 'overloaded', label: 'Overloaded server', percent: 30, mix: ['500', '503', '429', 'slow'] }
    ];
    // Calls that sign in or renew a token: one tick leaves them out.
    const SIGN_IN = /(?:^|[/._-])(?:log-?in|sign-?in|sso|auth|oauth2?|authorize|token|refresh|session|otp|captcha|saml|openid)(?:$|[/._?-])/i;
    function looksLikeSignIn(url) {
        try {
            return SIGN_IN.test(new URL(url).pathname);
        } catch (e) {
            return SIGN_IN.test(String(url));
        }
    }

    const api = { FAULTS, find, makeResponse, failsOrWaits, SHAKY_PRESETS, looksLikeSignIn };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapFaults = api;
})(typeof window !== 'undefined' ? window : globalThis);
