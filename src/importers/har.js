/**
 * SpliceTap HAR Importer
 * P6-6: turns a HAR file (HTTP Archive 1.2, as DevTools' "Save all as HAR
 * with content" writes it) into mock rules (UMD). Loads as: (a) a plain
 * script on the options page and in the popup, (b) a CommonJS module under
 * Jest.
 *
 *   { log: { version, creator, entries: [
 *       { startedDateTime, _resourceType: "fetch" | "xhr" | "document" | ...,
 *         request:  { method, url, headers, postData? },
 *         response: { status, statusText, headers,
 *                     content: { size, mimeType, text?, encoding? } } } ] } }
 *
 * The rules are made exactly as the DevTools panel's "Mock selected" makes
 * them (devtools/panel-helpers.js planBulkMocks), so a request mocked from a
 * HAR and one mocked from the panel are the same rule:
 *   - one mock per method and URL (the URL pattern is the redacted path,
 *     src/redact.js via patternFor, plus the GraphQL operation when the
 *     request names one); the last response wins;
 *   - status, Content-Type and body come from the response; a base64 body
 *     is decoded when its Content-Type is text. No other header is copied,
 *     so Authorization, Proxy-Authorization, Cookie and Set-Cookie never
 *     reach a rule;
 *   - by default only fetch and XHR calls (Chrome's `_resourceType`), as
 *     a mock acts only on those; options.includeAll takes every entry (a
 *     HAR from another browser or tool has no `_resourceType`);
 *   - an entry with a body over 1 MiB, a body that is not text, no body in
 *     the file, or no status a mock can serve is skipped with the reason;
 *     the import stops at 500 rules.
 * Every rule goes into ONE new group named after the file, created switched
 * off, so importing changes nothing until the group is switched on.
 *
 *   detect(json) -> boolean
 *   convert(json[, options]) -> { rules, skipped: [{name, reason}],
 *       warnings: [{name, message}], groups: [group], newGroup: true,
 *       total, converted, unit: 'request' }
 *   count(json[, options]) -> the number of rules convert() makes
 *   preview(json[, options]) -> one sentence for the import's confirmation step
 *   actionLabel(count) -> the confirming button's text
 *
 *   options.includeAll  every request type, not only fetch and XHR (default false)
 *   options.fileName    the file's name; the group is named after it
 *   options.validate    run the shared schema over every rule (default true)
 */
(function (global) {
    'use strict';

    const RULES_MAX = 500; // as many as addRules takes in one call
    const FILE_LABEL = 'HAR file';

    // What a skipped entry says, by planBulkMocks' code. DevTools' wording
    // talks about what DevTools handed over; a file says what it holds.
    const REASONS = {
        notPageCall: 'Not a fetch or XHR call (tick "Include every request type" to mock it anyway)',
        noStatus: 'It has no response status a mock can serve (200 to 599)',
        notText: 'Its response body is not text',
        tooLarge: 'Its response body is over 1 MiB',
        unreadable: 'The file does not include its response body (save the HAR "with content")',
        overLimit: `The import stops at ${RULES_MAX} rules`
    };

    const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

    function dep(globalName, modulePath) {
        if (global[globalName]) return global[globalName];
        try {
            return typeof require === 'function' ? require(modulePath) : null;
        } catch (e) {
            return null;
        }
    }
    const helpers = () => dep('SpliceTapPanelHelpers', '../../devtools/panel-helpers.js');
    const getSchema = () => dep('SpliceTapRuleSchema', '../rule-schema.js');
    function groupNameMax() {
        const schema = getSchema();
        return (schema && schema.LIMITS && schema.LIMITS.GROUP_NAME_MAX) || 60;
    }

    function entriesOf(json) {
        return isObj(json) && isObj(json.log) && Array.isArray(json.log.entries) ? json.log.entries : null;
    }

    /** A HAR: { log: { entries: [...] } }, with entries that have a request. */
    function detect(json) {
        const entries = entriesOf(json);
        if (!entries) return false;
        return entries.length === 0 || entries.some((e) => isObj(e) && isObj(e.request));
    }

    /** "report.har" -> "report.har"; a path or an over-long name is trimmed. */
    function groupNameFor(fileName, now) {
        const max = groupNameMax();
        // C0/C1 controls would be refused by the group's validation.
        const base = String(fileName || '').split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
        if (base) return base.length > max ? base.slice(0, max - 1) + '…' : base;
        const d = new Date(now === undefined ? Date.now() : now);
        const p = (n) => String(n).padStart(2, '0');
        return `HAR import ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    }

    let groupSeq = 0;
    function freshGroupId() {
        groupSeq += 1;
        return `group_har_${Date.now()}_${groupSeq}_${Math.random().toString(36).slice(2, 8)}`;
    }

    /** "GET https://api.example.com/users/[redacted]" — redacted as the log is, for the report. */
    function entryLabel(H, entry, index) {
        const row = H.rowFromHarEntry(entry);
        const url = row.shownUrl || '(no URL)';
        const label = `${row.method} ${url}`;
        return label.length > 160 ? label.slice(0, 159) + '…' : (row.shownUrl ? label : `Entry ${index + 1}`);
    }

    /**
     * The response body of one entry, as the DevTools panel decodes it, or
     * null when it is certainly over the limit (base64 is 4/3 of the bytes,
     * and any other text at least a byte a character), which is then refused
     * without decoding it.
     */
    function bodyOf(H, entry, includeAll) {
        // A request that will be skipped as not fetch or XHR is not decoded:
        // HARs are mostly images and scripts, some of them large.
        if (!includeAll && !H.isPageCall(entry)) return { text: '' };
        const response = isObj(entry.response) ? entry.response : {};
        const content = isObj(response.content) ? response.content : {};
        const text = content.text;
        if (typeof text === 'string' && text.length > H.MOCK_BODY_MAX * 4 / 3 + 4) return null;
        return H.decodeContent(text, content.encoding, H.contentTypeOf(entry), Number(content.size));
    }

    function convert(json, options) {
        const opts = Object.assign({ includeAll: false, validate: true }, isObj(options) ? options : {});
        // total and converted count requests (entries), not rules: the report
        // reads "Converted 20 of 120 HAR requests, imported 14".
        const out = { rules: [], skipped: [], warnings: [], groups: [], newGroup: true, total: 0, converted: 0, unit: 'request' };
        const entries = entriesOf(json);
        if (!entries) {
            out.skipped.push({ name: FILE_LABEL, reason: 'This is not a HAR file (expected {"log": {"entries": [...]}}).' });
            return out;
        }
        const H = helpers();
        if (!H || typeof H.planBulkMocks !== 'function') {
            out.skipped.push({ name: FILE_LABEL, reason: 'The HAR converter is not available here.' });
            return out;
        }
        const now = opts.now === undefined ? Date.now() : opts.now;
        const items = [];
        const indexOf = []; // items[i] is entries[indexOf[i]]
        const skippedAt = []; // [{ at, name, reason }], put in file order below
        entries.forEach((entry, index) => {
            if (!isObj(entry) || !isObj(entry.request)) {
                skippedAt.push({ at: index, name: `Entry ${index + 1}`, reason: 'It is not a HAR entry (no request).' });
                return;
            }
            let body;
            try {
                body = bodyOf(H, entry, opts.includeAll);
            } catch (e) {
                body = { binary: true };
            }
            if (body === null) {
                skippedAt.push({ at: index, name: entryLabel(H, entry, index), reason: REASONS.tooLarge });
                return;
            }
            items.push({ entry, body });
            indexOf.push(index);
        });
        out.total = entries.length;

        const plan = H.planBulkMocks(items, { anyResourceType: !!opts.includeAll, max: RULES_MAX, itemized: true, now });
        for (const item of plan.skippedItems) {
            const at = indexOf[item.index];
            skippedAt.push({ at, name: entryLabel(H, items[item.index].entry, at), reason: REASONS[item.code] || item.reason });
        }
        skippedAt.sort((a, b) => a.at - b.at);
        for (const { name, reason } of skippedAt) out.skipped.push({ name, reason });
        const groupName = groupNameFor(opts.fileName, now);
        const group = { id: freshGroupId(), name: groupName, enabled: false };
        const schema = getSchema();
        for (const draft of plan.rules) {
            const rule = Object.assign({}, draft, { groupId: group.id });
            if (opts.validate && schema && schema.validateRule) {
                const res = schema.validateRule(rule);
                if (!res.valid) {
                    out.skipped.push({ name: rule.name, reason: res.errors.join(' ') });
                    continue;
                }
            }
            out.rules.push(rule);
        }
        if (out.rules.length) out.groups.push(group);
        out.converted = out.rules.length + plan.duplicates;
        if (plan.duplicates > 0) {
            out.warnings.push({
                name: FILE_LABEL,
                message: `${plan.duplicates} earlier response${plan.duplicates === 1 ? '' : 's'} to the same method and URL ${plan.duplicates === 1 ? 'was' : 'were'} left out: the last one is the mock.`
            });
        }
        if (out.rules.length) {
            out.warnings.push({
                name: groupName,
                message: `The ${out.rules.length === 1 ? 'mock is' : `${out.rules.length} mocks are`} in a new group, "${groupName}", switched off: switch the group on to use ${out.rules.length === 1 ? 'it' : 'them'}.`
            });
        }
        return out;
    }

    function count(json, options) {
        return convert(json, Object.assign({}, isObj(options) ? options : {}, { validate: false })).rules.length;
    }

    /** What importing will do, said before it is done. */
    function preview(json, options) {
        const opts = isObj(options) ? options : {};
        const result = convert(json, Object.assign({}, opts, { validate: false }));
        const n = result.rules.length;
        const requests = `${result.total} request${result.total === 1 ? '' : 's'}`;
        if (!n) {
            return `This is a HAR file with ${requests}, but none can become a mock${opts.includeAll ? '' : ' (only fetch and XHR calls are used unless "Include every request type" is ticked)'}.`;
        }
        const left = result.skipped.length;
        return `This is a HAR file with ${requests}. SpliceTap makes ${n} mock${n === 1 ? '' : 's'}, one per method and URL, `
            + `in a new group "${result.groups[0].name}" that starts switched off`
            + (left ? `; ${left} request${left === 1 ? ' is' : 's are'} skipped, and the report says why.` : '.');
    }

    function actionLabel(n) {
        return `Import ${n} mock${n === 1 ? '' : 's'} from the HAR`;
    }

    const api = { detect, convert, count, preview, actionLabel, groupNameFor, RULES_MAX };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    global.SpliceTapImporters = global.SpliceTapImporters || {};
    global.SpliceTapImporters.har = api;
})(typeof window !== 'undefined' ? window : globalThis);
