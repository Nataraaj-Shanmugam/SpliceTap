/**
 * SpliceTap Rule Templates
 * The canonical set of starter rules (UMD).
 * Loads as: (a) a plain MAIN-world script, (b) a CommonJS module under Jest,
 * (c) via ESM side-effect import.
 *
 * These lived only in options/options.js, which meant the README advertised
 * six presets that the editor people actually use — the in-page overlay of 0.1.0, opened
 * by the popup, the context menu and the new-rule shortcut — did not have (PROD-3).
 * Copying them into the overlay would have created a third place for the same
 * knowledge to drift, on top of the two rule editors that already have
 * (CQ-1), so they live here instead and both editors read from one definition.
 *
 * Fields are named for the rule schema, not for either editor's form controls;
 * each editor maps them onto its own inputs.
 */
(function (global) {
    'use strict';

    // localhost or 127.0.0.1, any port or none, over http or https.
    const LOCAL_API_PATTERN = '/^https?:\\/\\/(localhost|127\\.0\\.0\\.1)(:\\d+)?\\//';

    const TEMPLATES = [
        {
            id: 'graphqlMock',
            label: 'GraphQL Mock',
            description: 'Mock one operation on a shared /graphql endpoint',
            rule: {
                type: 'mock',
                method: 'POST',
                url: '*/graphql*',
                graphqlOperation: 'getUsers',
                status: 200,
                mode: 'static',
                body: '{\n  "data": {}\n}'
            }
        },
        {
            id: 'patchResponse',
            label: 'Patch Response',
            description: 'Let the real response through and change a few fields',
            rule: {
                type: 'mock',
                method: 'GET',
                url: '*/api/*',
                mode: 'patch',
                patch: '{\n  "data": null\n}'
            }
        },
        {
            id: 'blockRequest',
            label: 'Block Request',
            description: 'Fail the request, as an offline or error state would',
            rule: {
                type: 'block',
                method: '*',
                url: '*/api/*'
            }
        },
        {
            id: 'delayRequest',
            label: 'Slow Request',
            description: 'Hold the request, then let it through — for spinners',
            rule: {
                type: 'delay',
                method: '*',
                url: '*/api/*',
                delayMs: 2000
            }
        },
        {
            id: 'redirectLocalhost',
            label: 'Redirect to localhost',
            description: 'Point a production API at your local server',
            rule: {
                type: 'redirect',
                method: '*',
                // PER-9: anchored at the origin. A redirect's result is the
                // destination with $1 substituted, so the pattern has to match
                // the WHOLE URL for the capture to be the only thing left. The
                // old '/\/(api\/.*)/' matched an absolute URL mid-string and
                // sent https://api.staging.example.com/api/users/7 to a
                // malformed hybrid of both hosts — the template's own use case.
                url: '/^https?:\\/\\/[^/]+\\/(api\\/.*)/',
                redirectDestination: 'http://localhost:3000/$1'
            }
        },
        {
            id: 'corsUnblock',
            label: 'CORS Unblock',
            description: 'Allow cross-origin responses from your local API',
            rule: {
                // C-15: scoped to localhost deliberately. This once defaulted to
                // url '*', so one click applied Access-Control-Allow-Origin: *
                // to every request on every site for as long as it stayed
                // enabled. Widening it has to be a deliberate act.
                //
                // The scope was '*://localhost/*', which requires "localhost/"
                // literally — so it never matched localhost:3000, i.e. almost
                // every local API, and the template silently did nothing in its
                // main use case (found headless). '*://localhost*' would fix
                // that but also match localhost.attacker.com, undoing C-15.
                // A regex pins the host exactly, port optional, and both the
                // interceptor and declarativeNetRequest's RE2 read it the same.
                type: 'headers',
                method: '*',
                url: LOCAL_API_PATTERN,
                headersModResponse: [
                    { op: 'set', name: 'Access-Control-Allow-Origin', value: '*' },
                    // PER-24: a preflight for PUT, PATCH or DELETE asks which
                    // methods are allowed, and a wildcard origin alone answers
                    // only the simple ones — those requests failed.
                    { op: 'set', name: 'Access-Control-Allow-Methods', value: 'GET, POST, PUT, PATCH, DELETE, OPTIONS' },
                    { op: 'set', name: 'Access-Control-Allow-Headers', value: '*' }
                ]
            }
        },
        {
            id: 'customUserAgent',
            label: 'Custom User-Agent',
            description: 'Send a different User-Agent to your local API',
            rule: {
                // C-15: same scoping reasoning, and the same pattern, as CORS
                // Unblock above.
                type: 'headers',
                method: '*',
                url: LOCAL_API_PATTERN,
                headersModRequest: [
                    { op: 'set', name: 'User-Agent', value: 'Mozilla/5.0 (SpliceTap)' }
                ]
            }
        },
        // B2-F11: three ready-made User-Agent strings. Same rule shape, scope
        // and reasoning as Custom User-Agent above (C-15): a request-header
        // `set` on the local-API pattern, so one click never rewrites the
        // User-Agent sent to every site. They sit before the request-body
        // template, which stays last. The strings follow what the browsers
        // send today: Safari and Chrome freeze the parts of the UA that used
        // to leak the OS build, so the iPhone says "iPhone OS 18_6" and the
        // Android one "Android 10; K"; Googlebot is the smartphone crawler
        // Google documents, with its Chrome version filled in.
        {
            id: 'userAgentIphone',
            label: 'User-Agent: iPhone (Safari)',
            description: 'Send an iPhone Safari User-Agent to your local API',
            rule: {
                type: 'headers',
                method: '*',
                url: LOCAL_API_PATTERN,
                headersModRequest: [
                    { op: 'set', name: 'User-Agent', value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1' }
                ]
            }
        },
        {
            id: 'userAgentAndroid',
            label: 'User-Agent: Android (Chrome)',
            description: 'Send an Android Chrome User-Agent to your local API',
            rule: {
                type: 'headers',
                method: '*',
                url: LOCAL_API_PATTERN,
                headersModRequest: [
                    { op: 'set', name: 'User-Agent', value: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Mobile Safari/537.36' }
                ]
            }
        },
        {
            id: 'userAgentGooglebot',
            label: 'User-Agent: Googlebot',
            description: 'Send the Googlebot smartphone User-Agent to your local API',
            rule: {
                type: 'headers',
                method: '*',
                url: LOCAL_API_PATTERN,
                headersModRequest: [
                    { op: 'set', name: 'User-Agent', value: 'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' }
                ]
            }
        },
        {
            // F3: last in the list, so the editors' first-option behaviour is
            // unchanged. The requestBody* fields are the flat form of the
            // rule's `requestBody` object: mode, then body (static, text) or
            // patch (patch, JSON text). The method is '*' because the rule
            // only ever acts on requests that carry a body — GET and HEAD
            // pass through it untouched — and a rule saved with GET is refused.
            id: 'modifyRequestBody',
            label: 'Modify request body (JSON patch)',
            description: 'Merge a few fields into the JSON body your page sends',
            rule: {
                type: 'requestBody',
                method: '*',
                url: '*/api/*',
                requestBodyMode: 'patch',
                requestBodyPatch: '{\n  "debug": true\n}'
            }
        }
    ];

    /**
     * CQ-2: HTTP reason phrase for a status code.
     *
     * Lives here — beside the other thing both editors need — because the
     * overlay hardcoded `statusText: 'OK'` regardless of the code, so a 404
     * mock created there reported "404 OK" to the page under test, while the
     * options page derived it correctly. Same class of drift as the templates.
     */
    const STATUS_TEXT = {
        200: 'OK', 201: 'Created', 202: 'Accepted', 204: 'No Content',
        301: 'Moved Permanently', 302: 'Found', 304: 'Not Modified',
        400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden',
        404: 'Not Found', 409: 'Conflict', 418: "I'm a Teapot",
        422: 'Unprocessable Entity', 429: 'Too Many Requests',
        500: 'Internal Server Error', 502: 'Bad Gateway',
        503: 'Service Unavailable', 504: 'Gateway Timeout'
    };

    function getStatusText(code) {
        return STATUS_TEXT[Number(code)] || '';
    }

    function listTemplates() {
        return TEMPLATES.map((t) => ({ id: t.id, label: t.label, description: t.description }));
    }

    function getTemplate(id) {
        const found = TEMPLATES.find((t) => t.id === id);
        // Returned as a deep copy so an editor mutating what it applies cannot
        // corrupt the shared definition for the next use.
        return found ? JSON.parse(JSON.stringify(found.rule)) : null;
    }

    const api = { listTemplates, getTemplate, getStatusText };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    global.SpliceTapTemplates = api;
})(typeof window !== 'undefined' ? window : globalThis);
