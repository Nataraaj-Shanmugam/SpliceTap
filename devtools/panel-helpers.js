/**
 * SpliceTap DevTools panel helpers (batch 2) - pure, no DOM and no chrome.* (UMD).
 *
 * Loads as a plain script in the panel and as a CommonJS module under Jest.
 *
 * P6-2 / P6-3: the "All requests" view's logic lives here too, so it is
 * unit-tested without a browser: reading a HAR entry from
 * chrome.devtools.network (a row, the request it describes, its decoded
 * body), turning it into a rule draft (Mock, Patch, Block, Delay) with
 * credentials left out and the URL redacted as captures are, planning a bulk
 * mock, and finding the interception-log entry that handled a request.
 */
(function (global) {
    'use strict';

    // P6-2: the URL redaction captures and the log use (src/redact.js), and
    // the MIME helpers the interceptor uses (src/patch.js). The panel loads
    // both before this file; Jest requires them.
    const Redact = global.SpliceTapRedact
        || (typeof require === 'function' ? require('../src/redact.js') : null);
    const Patch = global.SpliceTapPatch
        || (typeof require === 'function' ? require('../src/patch.js') : null);

    // A capture body is at most 100 KB; a <pre> of that is slow to lay out for
    // no reader's benefit, so the view stops here and says so.
    const BODY_VIEW_MAX = 20000;

    // P6-2: how many finished requests the All requests view keeps. The
    // oldest go first; DevTools' own Network panel still has the rest.
    const ALL_REQUESTS_MAX = 500;

    // P6-3: the request body sent with "Why not matched?", in UTF-8 bytes.
    // Enough for any GraphQL or payload condition; a bigger body is left out
    // and the conditions that need one say so.
    const NEAR_MISS_BODY_MAX = 64 * 1024;

    // P6-2: the largest response body a draft mock carries. Rules live in
    // chrome.storage.local, and the background explains requests with bodies
    // up to the same 1 MiB (B2-F10).
    const MOCK_BODY_MAX = 1024 * 1024;

    // src/rule-schema.js LIMITS: a rule name and a URL pattern.
    const RULE_NAME_MAX = 100;
    const RULE_URL_MAX = 500;
    // Statuses a static mock may serve (rule-schema: STATUS_MIN..STATUS_MAX).
    const MOCK_STATUS_MIN = 200;
    const MOCK_STATUS_MAX = 599;
    // The editor's default for a new delay rule.
    const DEFAULT_DELAY_MS = 1000;

    // P6-2: never copied into a rule, from the request or the response.
    const CREDENTIAL_HEADERS = ['authorization', 'proxy-authorization', 'cookie', 'set-cookie'];

    const REDACTED = '[redacted]';
    const TRUNCATED = '…[truncated]';

    /** "Content-Type: application/json" lines, in the order the capture has them. */
    function formatHeaders(headers) {
        if (!headers || typeof headers !== 'object') return [];
        return Object.keys(headers)
            .filter((name) => typeof headers[name] === 'string')
            .map((name) => name + ': ' + headers[name]);
    }

    /**
     * The body as the read-only view shows it: JSON re-indented, anything else
     * as is, cut at BODY_VIEW_MAX. { text, truncated }.
     */
    function formatBody(body) {
        let text = typeof body === 'string' ? body : '';
        try {
            const parsed = JSON.parse(text);
            if (parsed !== null && typeof parsed === 'object') text = JSON.stringify(parsed, null, 2);
        } catch (error) {
            // not JSON: shown exactly as captured
        }
        if (text.length > BODY_VIEW_MAX) return { text: text.slice(0, BODY_VIEW_MAX), truncated: true };
        return { text, truncated: false };
    }

    /** "200 OK" / "404" - the status line of the view. */
    function formatStatus(capture) {
        const status = capture && Number(capture.status);
        if (!status) return 'Status unknown';
        const text = capture.statusText ? ' ' + capture.statusText : '';
        return String(status) + text;
    }

    /** The URL of the options page's editor for a rule. */
    function editRulePath(ruleId) {
        return 'options/options.html?editRule=' + encodeURIComponent(ruleId);
    }

    // ---- P6-2: reading a HAR entry ------------------------------------------------

    const own = (object, key) => (object && typeof object === 'object' && Object.prototype.hasOwnProperty.call(object, key)
        ? object[key] : undefined);

    function requestOf(entry) {
        const request = own(entry, 'request');
        return request && typeof request === 'object' ? request : {};
    }

    function responseOf(entry) {
        const response = own(entry, 'response');
        return response && typeof response === 'object' ? response : {};
    }

    /** The request's method, upper-cased; GET when the entry has none. */
    function methodOf(entry) {
        const method = requestOf(entry).method;
        return typeof method === 'string' && method.trim() ? method.trim().toUpperCase().slice(0, 16) : 'GET';
    }

    function urlOf(entry) {
        const url = requestOf(entry).url;
        return typeof url === 'string' ? url : '';
    }

    // HAR's _resourceType (Chrome's own names) -> the resource type SpliceTap
    // rules use (src/rule-schema.js RESOURCE_TYPES). EventSource is handled by
    // the interceptor with fetch and XHR, so it counts as one of them. Chrome
    // reports a frame's document as "document" too; it cannot be told apart.
    const RESOURCE_TYPE_MAP = {
        fetch: 'fetch-xhr',
        xhr: 'fetch-xhr',
        eventsource: 'fetch-xhr',
        document: 'document',
        script: 'script',
        stylesheet: 'stylesheet',
        image: 'image',
        font: 'font',
        media: 'media',
        websocket: 'websocket',
        ping: 'ping'
    };

    /** The SpliceTap resource type of a HAR entry; "other" for anything else. */
    function resourceTypeOf(entry) {
        const raw = String(own(entry, '_resourceType') || '').toLowerCase();
        return Object.prototype.hasOwnProperty.call(RESOURCE_TYPE_MAP, raw) ? RESOURCE_TYPE_MAP[raw] : 'other';
    }

    /** Is this a request the in-page rules act on (fetch, XHR, EventSource)? */
    function isPageCall(entry) {
        return resourceTypeOf(entry) === 'fetch-xhr';
    }

    /** HAR [{name, value}] with the credential headers left out. */
    function withoutCredentialHeaders(list) {
        if (!Array.isArray(list)) return [];
        return list.filter((h) => h && typeof h.name === 'string' && typeof h.value === 'string'
            && CREDENTIAL_HEADERS.indexOf(h.name.toLowerCase()) === -1);
    }

    /** The value of a header in a HAR [{name, value}] list, any letter case; '' when absent. */
    function headerValue(list, name) {
        if (!Array.isArray(list)) return '';
        const wanted = String(name).toLowerCase();
        for (const h of list) {
            if (h && typeof h.name === 'string' && h.name.toLowerCase() === wanted && typeof h.value === 'string') return h.value;
        }
        return '';
    }

    /** The response's Content-Type: the header as sent, else the type DevTools reports. */
    function contentTypeOf(entry) {
        const response = responseOf(entry);
        const header = headerValue(withoutCredentialHeaders(response.headers), 'content-type');
        if (header) return header.slice(0, 256);
        const content = response.content && typeof response.content === 'object' ? response.content : {};
        return typeof content.mimeType === 'string' ? content.mimeType.slice(0, 256) : '';
    }

    /** "application/json; charset=utf-8" -> { essence: "application/json", charset: "utf-8" }. */
    function parseContentType(value) {
        const text = String(value || '');
        const parts = text.split(';');
        const essence = parts[0].trim().toLowerCase();
        let charset = '';
        for (let i = 1; i < parts.length; i++) {
            const m = /^\s*charset\s*=\s*"?([^";\s]+)"?\s*$/i.exec(parts[i]);
            if (m) charset = m[1].toLowerCase();
        }
        return { essence, charset };
    }

    /** Is a body of this Content-Type text (JSON, text/*, XML, JavaScript, form data, GraphQL)? */
    function isTextualContentType(value) {
        const { essence } = parseContentType(value);
        return !!(Patch && Patch.isTextualMimeEssence(essence));
    }

    function isJsonContentType(value) {
        const { essence } = parseContentType(value);
        return !!(Patch && Patch.isJsonMimeEssence(essence));
    }

    /**
     * What entry.getContent() handed back, as text. DevTools gives text as is
     * (encoding '') and base64 for what it holds as bytes; base64 is decoded
     * only when the Content-Type says the body is text, with its charset (or
     * UTF-8). { text } or { binary: true } (a body that is not text), or
     * { text: '' } for no body at all. `bodySize` (the HAR's
     * response.content.size) tells an empty body from one DevTools did not
     * keep: no content for a body that had bytes is { unreadable: true }.
     */
    function decodeContent(content, encoding, contentType, bodySize) {
        if (content === null || content === undefined) {
            return (typeof bodySize === 'number' && bodySize > 0) ? { unreadable: true } : { text: '' };
        }
        if (content === '') return { text: '' };
        if (typeof content !== 'string') return { binary: true };
        if (encoding !== 'base64') {
            // DevTools sends text it has decoded; a body it calls text but the
            // response calls an image is still an image.
            if (contentType && !isTextualContentType(contentType)) return { binary: true };
            return { text: content };
        }
        if (!isTextualContentType(contentType)) return { binary: true };
        let bytes;
        try {
            const binary = globalThis.atob(content);
            bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        } catch (error) {
            return { binary: true };
        }
        const { charset } = parseContentType(contentType);
        let decoder;
        try {
            decoder = new TextDecoder(charset || 'utf-8');
        } catch (error) {
            decoder = new TextDecoder('utf-8'); // a charset TextDecoder does not know
        }
        return { text: decoder.decode(bytes) };
    }

    function byteLength(text) {
        return new TextEncoder().encode(text).length;
    }

    /** 1234 -> "1.2 kB", as DevTools' Network panel writes sizes. */
    function formatSize(bytes) {
        if (typeof bytes !== 'number' || !isFinite(bytes) || bytes < 0) return '';
        if (bytes < 1000) return bytes + ' B';
        if (bytes < 1000 * 1000) return (bytes / 1000).toFixed(1) + ' kB';
        return (bytes / 1000 / 1000).toFixed(1) + ' MB';
    }

    /** 123.4 -> "123 ms", 1534 -> "1.53 s". */
    function formatDuration(ms) {
        if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return '';
        if (ms < 1000) return Math.round(ms) + ' ms';
        return (ms / 1000).toFixed(2) + ' s';
    }

    /**
     * One row of the All requests view, from a HAR entry. `url` is the
     * request's own URL (used to match and to mock); `shownUrl` is what the
     * view shows: redacted as the log redacts. size is what came over the
     * wire when DevTools knows it, else the body's size.
     */
    function rowFromHarEntry(entry) {
        const response = responseOf(entry);
        const content = response.content && typeof response.content === 'object' ? response.content : {};
        const status = Number(response.status);
        const transfer = Number(response._transferSize);
        const bodySize = Number(content.size);
        const url = urlOf(entry);
        const started = Date.parse(own(entry, 'startedDateTime'));
        const time = Number(own(entry, 'time'));
        return {
            method: methodOf(entry),
            status: Number.isInteger(status) && status > 0 ? status : 0,
            statusText: typeof response.statusText === 'string' ? response.statusText : '',
            harType: String(own(entry, '_resourceType') || 'other'),
            resourceType: resourceTypeOf(entry),
            url,
            shownUrl: Redact ? Redact.redactUrl(url) : url,
            size: transfer > 0 ? transfer : (bodySize >= 0 ? bodySize : -1),
            time: isFinite(time) && time >= 0 ? time : -1,
            contentType: contentTypeOf(entry),
            started: isFinite(started) ? started : 0
        };
    }

    /** startedDateTime, method and URL: one request, as getHAR and onRequestFinished both describe it. */
    function entryIdentity(entry) {
        return String(own(entry, 'startedDateTime') || '') + ' ' + methodOf(entry) + ' ' + urlOf(entry);
    }

    // ---- P6-2: rule drafts ------------------------------------------------------

    /**
     * The URL pattern a rule made from this URL gets: `*<path>*`, as Capture
     * makes it (P-4: the path, never the query string, wildcards around it).
     * The URL is redacted first with src/redact.js, as a capture's is; a path
     * segment that held a token is then `*` rather than "[redacted]", so the
     * secret stays out and the rule still matches the request. A root path
     * would make `*\/*` (every request on every site), so the host is named
     * instead: `*://host/`. Capped at the schema's URL length, ending in `*`.
     */
    function patternFor(rawUrl) {
        let redacted = Redact ? Redact.redactUrl(String(rawUrl || '')) : String(rawUrl || '');
        let truncated = false;
        if (redacted.endsWith(TRUNCATED)) {
            redacted = redacted.slice(0, -TRUNCATED.length);
            truncated = true;
        }
        let path;
        let host = '';
        let hasQuery = false;
        try {
            const parsed = new URL(redacted);
            path = parsed.pathname;
            host = parsed.host;
            hasQuery = !!parsed.search;
        } catch (error) {
            path = redacted.split(/[?#]/)[0] || '/';
        }
        if (!path.startsWith('/')) path = '/' + path;
        path = path.split(REDACTED).join('*');
        if (path === '/' && host && !truncated) return '*://' + host + '/' + (hasQuery ? '?*' : '');
        let pattern = '*' + path + '*';
        if (pattern.length > RULE_URL_MAX) pattern = pattern.slice(0, RULE_URL_MAX - 1) + '*';
        return pattern.replace(/\*{2,}/g, '*');
    }

    /** The GraphQL operation a request names (in a JSON body, or ?operationName=), or ''. */
    function graphqlOperationOf(entry) {
        const request = requestOf(entry);
        const post = request.postData && typeof request.postData === 'object' ? request.postData : null;
        if (post && typeof post.text === 'string' && post.text.length <= NEAR_MISS_BODY_MAX) {
            try {
                const body = JSON.parse(post.text);
                if (body && typeof body === 'object' && !Array.isArray(body)
                    && typeof body.operationName === 'string' && /^[_A-Za-z][_0-9A-Za-z]{0,99}$/.test(body.operationName)) {
                    return body.operationName;
                }
            } catch (error) {
                // not JSON
            }
        }
        try {
            const name = new URL(urlOf(entry)).searchParams.get('operationName');
            if (name && /^[_A-Za-z][_0-9A-Za-z]{0,99}$/.test(name)) return name;
        } catch (error) {
            // no query
        }
        return '';
    }

    function ruleName(verb, method, pattern, operation) {
        const name = verb + (method === 'GET' ? '' : ' ' + method) + ' ' + pattern + (operation ? ' (' + operation + ')' : '');
        return name.length > RULE_NAME_MAX ? name.slice(0, RULE_NAME_MAX - 1) + '…' : name;
    }

    /** match.method and match.url, plus the GraphQL operation when the request names one. */
    function matchFor(entry) {
        const match = { method: methodOf(entry), url: patternFor(urlOf(entry)) };
        const operation = graphqlOperationOf(entry);
        if (operation) match.graphql = { operationName: operation };
        return match;
    }

    /** True when `text` is a JSON object (not an array): what Patch needs. */
    function isJsonObjectText(text) {
        try {
            const parsed = JSON.parse(text);
            return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
        } catch (error) {
            return false;
        }
    }

    /**
     * Which row actions this request offers, before its body is read. Mock,
     * Patch and Delay act on fetch, XHR and EventSource only, so other rows
     * offer Block (which reaches every resource type) and "Why not matched?".
     * Mock and Patch also need a final status a mock can serve.
     *
     * P6-6: `options.anyResourceType` treats every request as one a mock can
     * answer — the HAR importer's "every request type", for a HAR whose
     * entries carry no `_resourceType` (one not saved by Chrome) or whose API
     * calls Chrome filed as "other". The rule still acts only on fetch, XHR
     * and EventSource calls to that URL.
     */
    function actionsFor(entry, options) {
        const row = rowFromHarEntry(entry);
        const page = row.resourceType === 'fetch-xhr' || !!(options && options.anyResourceType);
        const servable = row.status === 304 || (row.status >= MOCK_STATUS_MIN && row.status <= MOCK_STATUS_MAX);
        return { mock: page && servable, patch: page && servable, block: true, delay: page };
    }

    /**
     * A rule draft from a request seen in DevTools, saved switched off (the
     * editor it opens in switches it on when the user saves, as for a
     * capture). mode: 'mock' | 'patch' | 'block' | 'delay'. For mock and
     * patch, `body` is the decoded response body ({ text } or { binary }
     * from decodeContent, or { unreadable } when DevTools did not hand it
     * over). Returns { ok: true, rule, referenceBody } or
     * { ok: false, reason, code }.
     *
     * Only status, content type and body are copied, never another header,
     * so Authorization, Proxy-Authorization, Cookie and Set-Cookie cannot
     * reach the rule; the URL is redacted (patternFor).
     */
    function ruleDraft(entry, mode, options) {
        const opts = options || {};
        const row = rowFromHarEntry(entry);
        const match = matchFor(entry);
        const operation = match.graphql ? match.graphql.operationName : '';
        const now = new Date(opts.now === undefined ? Date.now() : opts.now).toISOString();
        const base = (verb, type) => ({
            ...(typeof opts.id === 'string' && opts.id ? { id: opts.id } : {}),
            name: ruleName(verb, match.method, match.url, operation),
            enabled: false,
            type,
            created: now,
            lastModified: now,
            match
        });
        const actions = actionsFor(entry, opts);

        if (mode === 'block') {
            // F1: a new block rule applies to all requests, as the editor's
            // default; limited to this request's resource type, so blocking a
            // script does not also block a page at the same path.
            const rule = base('Block', 'block');
            rule.appliesTo = 'all';
            rule.match = { method: match.method, url: match.url, resourceTypes: [row.resourceType] };
            return { ok: true, rule };
        }
        if (mode === 'delay') {
            if (!actions.delay) return { ok: false, code: 'notPageCall', reason: 'Delay acts on fetch, XHR and EventSource requests only' };
            const rule = base('Delay', 'delay');
            rule.delayMs = DEFAULT_DELAY_MS;
            return { ok: true, rule };
        }
        if (mode !== 'mock' && mode !== 'patch') return { ok: false, code: 'mode', reason: 'Unknown action' };

        if (!actions.mock) {
            return row.resourceType === 'fetch-xhr' || opts.anyResourceType
                ? { ok: false, code: 'noStatus', reason: 'This request has no response status a mock can serve' }
                : { ok: false, code: 'notPageCall', reason: 'Mocks answer fetch, XHR and EventSource requests only' };
        }
        const body = opts.body || { text: '' };
        // getContent never answered (the panel gives up after a while): an
        // empty mock would look like a copy of the response and is not one.
        if (body.unreadable) return { ok: false, code: 'unreadable', reason: 'DevTools did not hand over the response body, so it cannot be mocked from here' };
        if (body.binary) return { ok: false, code: 'notText', reason: 'The response body is not text, so it cannot be mocked from here' };
        const text = typeof body.text === 'string' ? body.text : '';
        if (byteLength(text) > MOCK_BODY_MAX) {
            return { ok: false, code: 'tooLarge', reason: 'The response body is over 1 MiB, too large to mock' };
        }
        const contentType = row.contentType;
        // A 304 is a cache revalidation: the body DevTools holds is the cached
        // 200 response, which is what a mock should serve.
        const statusCode = row.status === 304 ? 200 : row.status;
        const statusText = row.status === 304 ? 'OK' : row.statusText;

        if (mode === 'patch') {
            if (!isJsonObjectText(text)) return { ok: false, code: 'notJsonObject', reason: 'Patch needs a JSON object response; use Mock for this one' };
            const rule = base('Patch', 'mock');
            rule.response = {
                statusCode, statusText,
                headers: contentType ? { 'Content-Type': contentType } : {},
                body: {},
                delay: 0,
                mode: 'patch',
                patch: {}
            };
            return { ok: true, rule, referenceBody: text };
        }

        let parsed = null;
        try {
            parsed = JSON.parse(text);
        } catch (error) {
            parsed = null;
        }
        const rule = base('Mock', 'mock');
        rule.response = {
            statusCode, statusText,
            headers: contentType ? { 'Content-Type': contentType } : {},
            body: parsed !== null && typeof parsed === 'object' ? parsed : text,
            delay: 0,
            mode: 'static'
        };
        // RD-2: the JSON as it arrived, keys in its order.
        if (parsed !== null && typeof parsed === 'object') rule.response.bodyText = text;
        return { ok: true, rule, referenceBody: text };
    }

    // ---- P6-2: bulk mock --------------------------------------------------------

    /** "DevTools mocks 2026-12-08 14:03:05", in the user's local time. */
    function bulkGroupName(date) {
        const d = date instanceof Date && !isNaN(date.getTime()) ? date : new Date();
        const p = (n) => String(n).padStart(2, '0');
        return 'DevTools mocks ' + d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
            ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
    }

    /**
     * Mock rules for the selected requests: one per method, URL pattern and
     * GraphQL operation (the rule they would make), from the latest request of
     * each, all in `groupId` and switched on (the group is what is off).
     * `items`: [{ entry, body }] with body from decodeContent. The rules are
     * ordered most specific path first, so `*\/api/items*` does not take
     * `/api/items/7` from a mock made for it in the same batch.
     *
     * Returns { rules, skipped: { notText, notPageCall, noStatus, tooLarge, unreadable }, duplicates }.
     *
     * P6-6, for the HAR importer (DevTools passes none of these):
     *   options.anyResourceType  every request may become a mock (actionsFor)
     *   options.max              at most this many rules; a request that would
     *                            make one more is skipped as 'overLimit'
     *   options.itemized         also return skippedItems: [{ index, code,
     *                            reason }] (index into `items`) and overLimit
     */
    function planBulkMocks(items, options) {
        const opts = options || {};
        const list = Array.isArray(items) ? items : [];
        const byKey = new Map();
        const skipped = { notText: 0, notPageCall: 0, noStatus: 0, tooLarge: 0, unreadable: 0 };
        const max = Number.isInteger(opts.max) && opts.max > 0 ? opts.max : Infinity;
        const skippedItems = [];
        let overLimit = 0;
        let duplicates = 0;
        let seq = 0;
        for (let index = 0; index < list.length; index++) {
            const item = list[index];
            if (!item || !item.entry) continue;
            const draft = ruleDraft(item.entry, 'mock', { body: item.body, now: opts.now, anyResourceType: !!opts.anyResourceType });
            if (!draft.ok) {
                if (Object.prototype.hasOwnProperty.call(skipped, draft.code)) skipped[draft.code]++;
                skippedItems.push({ index, code: draft.code, reason: draft.reason });
                continue;
            }
            const m = draft.rule.match;
            const key = m.method + ' ' + m.url + ' ' + (m.graphql ? m.graphql.operationName : '');
            const started = rowFromHarEntry(item.entry).started;
            const previous = byKey.get(key);
            if (!previous && byKey.size >= max) {
                overLimit++;
                skippedItems.push({ index, code: 'overLimit', reason: 'The import stops at ' + max + ' rules' });
                continue;
            }
            if (previous) {
                duplicates++;
                if (started < previous.started) continue; // keep the latest response
            }
            byKey.set(key, { draft, started, order: previous ? previous.order : seq++ });
        }
        const chosen = Array.from(byKey.values());
        const specificity = (rule) => rule.match.url.replace(/\*/g, '').length;
        chosen.sort((a, b) => (specificity(b.draft.rule) - specificity(a.draft.rule)) || (a.order - b.order));
        const rules = chosen.map(({ draft }, i) => {
            // No id unless one is given: the background mints one for each.
            const rule = { ...draft.rule, enabled: true };
            delete rule.id;
            if (typeof opts.idFor === 'function') rule.id = opts.idFor(i);
            if (opts.groupId) rule.groupId = opts.groupId;
            return rule;
        });
        return opts.itemized ? { rules, skipped, duplicates, skippedItems, overLimit } : { rules, skipped, duplicates };
    }

    /** "3 skipped: 2 with a body that is not text, 1 not a fetch or XHR call." ('' when none). */
    function describeSkipped(skipped) {
        const parts = [];
        const add = (n, one, many) => { if (n > 0) parts.push(n + ' ' + (n === 1 ? one : many)); };
        add(skipped.notText, 'with a body that is not text', 'with a body that is not text');
        add(skipped.notPageCall, 'not a fetch or XHR call', 'not fetch or XHR calls');
        add(skipped.noStatus, 'with no status a mock can serve', 'with no status a mock can serve');
        add(skipped.tooLarge, 'with a body over 1 MiB', 'with a body over 1 MiB');
        add(skipped.unreadable, 'whose body DevTools did not hand over', 'whose body DevTools did not hand over');
        const total = skipped.notText + skipped.notPageCall + skipped.noStatus + skipped.tooLarge + (skipped.unreadable || 0);
        return total ? total + ' skipped: ' + parts.join(', ') + '.' : '';
    }

    // ---- P6-3: why a request was not matched -----------------------------------

    /**
     * What "Why not matched?" sends the background (explainRequest): the URL,
     * method, request headers as an object (a repeated header joined with
     * ", "; HTTP/2 pseudo-headers left out), the body when it is text of at
     * most NEAR_MISS_BODY_MAX bytes, the page, and the resource type. The
     * headers are those on the wire, so they include ones the browser adds.
     */
    function requestFacts(entry, pageUrl) {
        const request = requestOf(entry);
        const headers = {};
        let count = 0;
        for (const h of Array.isArray(request.headers) ? request.headers : []) {
            if (!h || typeof h.name !== 'string' || typeof h.value !== 'string' || h.name.startsWith(':')) continue;
            if (h.name.length > 256 || h.value.length > 8192) continue;
            const key = h.name.toLowerCase();
            if (Object.prototype.hasOwnProperty.call(headers, key)) {
                headers[key] += ', ' + h.value;
            } else {
                if (count >= 100) continue;
                headers[key] = h.value;
                count++;
            }
        }
        const facts = { url: urlOf(entry), method: methodOf(entry), headers, resourceType: resourceTypeOf(entry) };
        const post = request.postData && typeof request.postData === 'object' ? request.postData : null;
        if (post && typeof post.text === 'string' && post.text !== '') {
            if (byteLength(post.text) <= NEAR_MISS_BODY_MAX) facts.body = post.text;
            else facts.bodyLeftOut = true;
        }
        if (typeof pageUrl === 'string' && /^https?:/i.test(pageUrl)) facts.pageUrl = pageUrl;
        return facts;
    }

    /**
     * The interception-log entry for this request, if a rule handled it: the
     * same method and redacted URL (the log stores URLs redacted), logged from
     * shortly before the request started to a little after it finished.
     * The latest such entry, or null.
     */
    function findHandlingLogEntry(entry, logEntries) {
        if (!Array.isArray(logEntries)) return null;
        const row = rowFromHarEntry(entry);
        const url = row.shownUrl;
        const from = row.started - 2000;
        const to = row.started + Math.max(0, row.time) + 5000;
        let best = null;
        for (const logged of logEntries) {
            if (!logged || logged.kind === 'chaos' || !logged.ruleId) continue;
            if (logged.url !== url || String(logged.method || 'GET').toUpperCase() !== row.method) continue;
            const ts = Number(logged.ts);
            if (row.started && (!(ts >= from) || !(ts <= to))) continue;
            if (!best || ts >= Number(best.ts)) best = logged;
        }
        return best;
    }

    // P6-3: how each condition the background judges is named in the view.
    const CONDITION_LABELS = {
        url: 'URL',
        method: 'Method',
        headers: 'Header',
        graphql: 'GraphQL',
        payload: 'Payload',
        pageDomains: 'Page domain',
        resourceTypes: 'Resource type',
        callFilter: 'Call filter',
        network: 'Network-layer rule'
    };

    function conditionLabel(condition) {
        return Object.prototype.hasOwnProperty.call(CONDITION_LABELS, condition) ? CONDITION_LABELS[condition] : String(condition);
    }

    const api = {
        BODY_VIEW_MAX, formatHeaders, formatBody, formatStatus, editRulePath,
        // P6-2
        ALL_REQUESTS_MAX, MOCK_BODY_MAX, NEAR_MISS_BODY_MAX, CREDENTIAL_HEADERS, DEFAULT_DELAY_MS,
        resourceTypeOf, isPageCall, withoutCredentialHeaders, headerValue, contentTypeOf, parseContentType,
        isTextualContentType, isJsonContentType, decodeContent, formatSize, formatDuration, rowFromHarEntry,
        entryIdentity, patternFor, graphqlOperationOf, isJsonObjectText, actionsFor, ruleDraft,
        bulkGroupName, planBulkMocks, describeSkipped,
        // P6-3
        requestFacts, findHandlingLogEntry, conditionLabel
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    global.SpliceTapPanelHelpers = api;
})(typeof window !== 'undefined' ? window : globalThis);
