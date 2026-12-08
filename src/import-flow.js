/**
 * SpliceTap import flow (P6-6): reading an import, offering a converter,
 * the replace confirmation, the write and the report — shared by the
 * popup's Data tab (pasted text) and the options page (a chosen or dropped
 * file), so a file and a paste go through exactly the same checks.
 *
 * Moved out of popup/popup.js unchanged in behaviour; what differs between
 * the two hosts is passed in:
 *
 *   SpliceTapImportFlow.create({
 *     helpers,            SpliceTapPopupHelpers (planGroupImport, findImporter, ...)
 *     sendMessage(m),     to the background; looked up on every call, so a
 *                         stub a test installs on the host is used
 *     announce(text, type), showError(text), showNotification(text),
 *     snapshot(),         the host's { rules, groups } as last loaded
 *     readSource(),       the text to import (default: the #importJson box)
 *     clearSource(),      empty it after an import
 *     converterOptions(), extra options for a converter (the HAR importer's
 *                         includeAll and fileName)
 *     onImported({ rules, groups, scenarios, activeScenario }), the host
 *                         refreshes its views (scenarios and activeScenario
 *                         only when the import changed them)
 *     afterImport(),      the host's own clean-up once the report is shown
 *     messages: { empty } what to say when there is nothing to import
 *     ids: { ... }        element ids, when they differ from the popup's
 *   })
 *
 * The confirmation steps are the popup's: a converter's "Convert N <Tool>
 * rules" (or the importer's own action label) replaces Import while the
 * input is another tool's export; with "Keep existing rules" off the first
 * click arms "Replace all N rules — confirm"; the report lists what was
 * converted, skipped (with reasons) and approximated, until dismissed.
 * P6-9: a SpliceTap export that carries scenarios shows "Also import its N
 * scenarios" (ticked); they are added after the rules, with their rule and
 * group ids carried over to the ids the import stored.
 * Loads as a plain script on both pages and as a CommonJS module in Jest.
 */
(function (global) {
    'use strict';

    const DEFAULT_IDS = {
        source: 'importJson',
        merge: 'importMerge',
        confirm: 'importConfirmBtn',
        convert: 'importConvertBtn',
        offer: 'importOffer',
        replaceWarn: 'importReplaceWarn',
        report: 'importReport',
        trigger: 'importToggleBtn',
        // P6-9: the "Also import its N scenarios" offer.
        scenariosRow: 'importScenariosRow',
        scenarios: 'importScenarios',
        scenariosLabel: 'importScenariosLabel'
    };

    /** Fields that describe this browser's use of a rule, not the rule. */
    const RUNTIME_FIELDS = ['hitCount', 'testStatus', 'testError', 'dnrRuleId'];

    function stripRuntimeFields(rule) {
        const clean = { ...rule };
        for (const key of RUNTIME_FIELDS) delete clean[key];
        return clean;
    }

    /**
     * PER-62: a stable fingerprint of what a rule DOES — type, match and
     * payload — ignoring identity and bookkeeping (id, name, enabled, dates,
     * counters). Two rules with the same fingerprint are exact duplicates.
     */
    function ruleSignature(rule) {
        const IGNORED = new Set(['id', 'name', 'enabled', 'created', 'lastModified', 'contentModified', 'hitCount', 'testStatus', 'testError', 'dnrRuleId']);
        const canon = (value) => {
            if (Array.isArray(value)) return value.map(canon);
            if (value && typeof value === 'object') {
                return Object.keys(value).sort().reduce((out, key) => { out[key] = canon(value[key]); return out; }, {});
            }
            return value;
        };
        const body = {};
        for (const key of Object.keys(rule)) if (!IGNORED.has(key)) body[key] = rule[key];
        if (!body.type) body.type = 'mock'; // legacy v1 rules have no type
        return JSON.stringify(canon(body));
    }

    /**
     * PER-27: the background names each rule it refused and why, as
     * { name, errors }. Older builds sent bare strings; accept both.
     */
    function normalizeRejected(list) {
        return (Array.isArray(list) ? list : []).map((item) => {
            if (item && typeof item === 'object') {
                const errors = Array.isArray(item.errors) ? item.errors : (item.error ? [item.error] : []);
                return { name: item.name ? String(item.name) : '', errors: errors.map(String) };
            }
            return { name: '', errors: [String(item)] };
        });
    }

    const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

    function escapeHtml(text) {
        const common = global.SpliceTapCommon;
        if (common && typeof common.escapeHtml === 'function') return common.escapeHtml(text);
        return String(text === undefined || text === null ? '' : text)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    /** P6-9: the scenarios a SpliceTap export carries ([] when none, or not an export). */
    function sourceScenarios(parsed) {
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.rules)) return [];
        return Array.isArray(parsed.scenarios)
            ? parsed.scenarios.filter((s) => s && typeof s === 'object' && !Array.isArray(s))
            : [];
    }

    function generateId() {
        const common = global.SpliceTapCommon;
        if (common && typeof common.generateId === 'function') return common.generateId();
        return `rule_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    }

    class ImportFlow {
        constructor(host) {
            this.host = host || {};
            this.helpers = this.host.helpers || global.SpliceTapPopupHelpers;
            this.ids = { ...DEFAULT_IDS, ...(this.host.ids || {}) };
            // PER-62: what the last import skipped, shown inline until dismissed.
            this.importReport = null;
            // PER-62: replace-mode import needs a second, confirming click.
            this.replaceArmed = 0;
            // B2-F6 / B3-IMPORTERS: set while the input is an export from a
            // tool a loaded importer can take: { id, label, count, importer,
            // candidate, note, actionLabel } - which tool, how many rules,
            // what to hand convert(), and (P6-6) the importer's own wording.
            this.importOffer = null;
            this._importCheckTimer = null;
        }

        el(key) {
            return typeof document === 'undefined' ? null : document.getElementById(this.ids[key]);
        }

        // ---- the host --------------------------------------------------------

        sendMessage(message) { return this.host.sendMessage(message); }
        announce(message, type) { if (this.host.announce) this.host.announce(message, type); }
        showError(message) { if (this.host.showError) this.host.showError(message); }
        showNotification(message) { if (this.host.showNotification) this.host.showNotification(message); }
        snapshot() {
            const s = this.host.snapshot ? this.host.snapshot() : null;
            return { rules: (s && Array.isArray(s.rules)) ? s.rules : [], groups: (s && Array.isArray(s.groups)) ? s.groups : [] };
        }
        readSource() {
            if (this.host.readSource) return String(this.host.readSource() || '');
            const ta = this.el('source');
            return (ta && ta.value) || '';
        }
        clearSource() {
            if (this.host.clearSource) {
                this.host.clearSource();
                return;
            }
            const ta = this.el('source');
            if (ta) ta.value = '';
        }
        converterOptions() {
            const opts = this.host.converterOptions ? this.host.converterOptions() : null;
            return opts && typeof opts === 'object' ? opts : {};
        }
        message(key, fallback) {
            const m = this.host.messages && this.host.messages[key];
            return typeof m === 'string' && m ? m : fallback;
        }

        // ---- the confirmation step -------------------------------------------

        /**
         * PER-62: keep the confirm button's wording in step with the mode. With
         * "Keep existing rules" off the import REPLACES everything, so the button
         * says exactly what it will do, and a pending confirmation is cancelled.
         */
        updateImportMode() {
            const merge = this.el('merge');
            const btn = this.el('confirm');
            const convert = this.el('convert');
            const warn = this.el('replaceWarn');
            const count = this.snapshot().rules.length;
            const replacing = !!merge && !merge.checked && count > 0;
            const offer = this.importOffer;

            this.replaceArmed = 0;
            // B2-F6 / B3-IMPORTERS: while the input is another tool's export,
            // "Convert N <Tool> rules" is the primary action and the plain Import
            // (which could only refuse it) steps aside.
            const style = (button, label) => {
                button.textContent = label;
                button.classList.toggle('is-danger', replacing);
                button.classList.toggle('is-primary', !replacing);
            };
            if (btn) {
                btn.hidden = !!offer;
                style(btn, replacing ? `Replace all ${plural(count, 'rule')}` : 'Import');
            }
            if (convert) {
                convert.hidden = !offer;
                if (offer) {
                    style(convert, replacing
                        ? `Replace all ${count} with ${offer.count} converted`
                        : (offer.actionLabel || this.helpers.convertLabel(offer.count, offer.label)));
                }
            }
            const note = this.el('offer');
            if (note) {
                note.hidden = !offer;
                note.textContent = offer ? this.offerText(offer) : '';
            }
            if (warn) {
                warn.hidden = true;
                warn.textContent = '';
            }
        }

        /** What the input is and what converting it does (P6-6: the importer may say it itself). */
        offerText(offer) {
            return offer.note
                || `This looks like a ${offer.label} export with ${plural(offer.count, 'rule')}. SpliceTap converts what it can and lists anything it could not.`;
        }

        /** The offer, plus how to act on it, for the live region. */
        offerAnnouncement(offer) {
            const label = offer.actionLabel || this.helpers.convertLabel(offer.count, offer.label);
            return offer.note
                ? `${offer.note} Use "${label}" to import them.`
                : `This looks like a ${offer.label} export with ${plural(offer.count, 'rule')}. Use "${label}" to import them.`;
        }

        /**
         * B2-F6: look at the input a moment after the last keystroke and, if
         * it is another tool's export, offer to convert it. Nothing here can
         * throw: a half-typed paste is simply not JSON yet.
         */
        scheduleImportCheck() {
            clearTimeout(this._importCheckTimer);
            this._importCheckTimer = setTimeout(() => this.refreshImportOffer({ announce: true }), 150);
        }

        /**
         * Parse the input. Returns one of
         *   { empty: true }
         *   { parsed, candidates: [parsed] }            JSON
         *   { xml: true, candidates: [text, document] } markup (Charles exports are XML)
         *   { error }                                   neither
         * `candidates` are the forms an importer's detect() is tried with.
         */
        readImportJson() {
            const raw = this.readSource().trim();
            if (!raw) return { empty: true };
            try {
                const parsed = JSON.parse(raw);
                return { parsed, candidates: [parsed] };
            } catch (error) {
                if (!this.helpers.looksLikeXml(raw)) return { error };
                // B3-IMPORTERS: Charles exports are XML. An importer gets the text and,
                // if it parses, the document; a document that does not parse is not offered.
                const candidates = [raw];
                try {
                    const doc = new DOMParser().parseFromString(raw, 'text/xml');
                    if (!doc.getElementsByTagName('parsererror').length) candidates.push(doc);
                } catch (parseError) {
                    // The text alone is still tried.
                }
                return { xml: true, raw, candidates };
            }
        }

        /**
         * Decide whether the input is an export from a tool an importer is
         * loaded for, and show or hide the "Convert N <Tool> rules" action to
         * match. Returns the offer or null.
         */
        refreshImportOffer({ announce = false } = {}) {
            const helpers = this.helpers;
            const read = this.readImportJson();
            this.updateScenarioOffer(read);
            let next = null;
            if (read.candidates && !(read.parsed !== undefined && helpers.looksNative(read.parsed))) {
                const hit = helpers.findImporter(helpers.availableImporters(), read.candidates);
                if (hit) {
                    const options = this.converterOptions();
                    const importer = hit.entry.importer;
                    const count = helpers.countImportable(hit.entry, hit.candidate, options);
                    let note = '';
                    let actionLabel = '';
                    try {
                        if (typeof importer.preview === 'function') note = String(importer.preview(hit.candidate, options) || '');
                        if (typeof importer.actionLabel === 'function') actionLabel = String(importer.actionLabel(count) || '');
                    } catch (error) {
                        note = '';
                        actionLabel = '';
                    }
                    next = { id: hit.entry.id, label: hit.entry.label, importer, candidate: hit.candidate, count, note, actionLabel };
                }
            }
            const was = this.importOffer;
            if (!next && !was) return null;
            if (next && was && next.count === was.count && next.id === was.id && next.note === was.note) {
                // Same tool, same size: keep the button, but convert what is in the input now.
                this.importOffer = next;
                return next;
            }
            this.importOffer = next;
            // A replace confirmation was for the other action; start it over.
            this.updateImportMode();
            if (next && announce) this.announce(this.offerAnnouncement(next), 'info');
            return next;
        }

        /**
         * P6-9: show "Also import its N scenarios" while the input is a
         * SpliceTap export that has some. It starts ticked each time it
         * appears; untick it to import the rules alone.
         */
        updateScenarioOffer(read) {
            const row = this.el('scenariosRow');
            if (!row) return;
            const count = read && read.parsed !== undefined ? sourceScenarios(read.parsed).length : 0;
            const box = this.el('scenarios');
            if (count && row.hidden && box) box.checked = true;
            row.hidden = !count;
            const label = this.el('scenariosLabel');
            if (label) label.textContent = count ? `Also import its ${plural(count, 'scenario')}` : '';
        }

        /** The scenarios to import with these rules: [] unless offered and ticked. */
        wantedScenarios(parsed) {
            const row = this.el('scenariosRow');
            const box = this.el('scenarios');
            if (!row || row.hidden || !box || !box.checked) return [];
            return sourceScenarios(parsed);
        }

        /**
         * P6-6: one sentence on what the input holds, for a host that does not
         * show the input itself (the options page shows a file's name, not its
         * text). null when there is nothing to describe.
         */
        describeSource() {
            const read = this.readImportJson();
            if (read.empty) return null;
            const offer = this.refreshImportOffer({ announce: false });
            if (offer) return this.offerText(offer);
            if (read.error) return 'This is not JSON or XML that SpliceTap can read.';
            if (read.xml) return 'This XML is not an export SpliceTap can convert (it reads Charles rewrite, map-remote and block-list exports).';
            const parsed = read.parsed;
            const rules = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.rules) ? parsed.rules : null);
            if (!rules || !rules.length) return 'No rules were found in this file.';
            const groups = parsed && !Array.isArray(parsed) && Array.isArray(parsed.groups) ? parsed.groups.length : 0;
            const scenarios = sourceScenarios(parsed).length; // P6-9
            return `A SpliceTap export with ${plural(rules.length, 'rule')}${groups ? ` in ${plural(groups, 'group')}` : ''}`
                + `${scenarios ? `, and ${plural(scenarios, 'scenario')}` : ''}.`;
        }

        /** Typing or toggling after the warning appeared cancels the confirmation. */
        disarmReplace() {
            if (this.replaceArmed) this.updateImportMode();
        }

        /** First click of a replace-mode import: say what is about to be lost. */
        armReplace(count) {
            // B2-F6: the Convert button is the primary action while it is showing.
            const btn = this.el(this.importOffer ? 'convert' : 'confirm');
            const warn = this.el('replaceWarn');
            const noun = plural(count, 'rule');
            this.replaceArmed = count;
            if (btn) {
                btn.textContent = `Replace all ${noun} — confirm`;
                btn.classList.add('is-danger');
                btn.classList.remove('is-primary');
            }
            const message = `This deletes your ${noun} and cannot be undone. Click again to replace them, or tick "Keep existing rules".`;
            if (warn) {
                warn.textContent = message;
                warn.hidden = false;
            }
            this.announce(message, 'error');
        }

        /**
         * PER-62: say what the last import skipped and why, until dismissed. It
         * used to be a 3-second green toast with a count and no names; the
         * background had already worked out each reason.
         */
        renderImportReport() {
            const el = this.el('report');
            if (!el) return;
            const report = this.importReport;
            if (!report) {
                el.hidden = true;
                el.innerHTML = '';
                return;
            }

            const skipped = report.skipped || [];
            const warnings = report.warnings || [];
            const converted = report.converted || [];
            const titleId = `${this.ids.report}Title`;
            const dismissId = `${this.ids.report}Dismiss`;
            el.hidden = false;
            el.className = `import-report${skipped.length ? ' is-error' : ''}`;
            el.setAttribute('role', 'group');
            el.setAttribute('aria-labelledby', titleId);
            const items = skipped.map((item) => `
                <li><span class="ir-name">${escapeHtml(item.name || '(unnamed rule)')}</span><span class="ir-reason">${escapeHtml((item.errors || []).join('; ') || 'not valid')}</span></li>`).join('');
            // B2-F6: a conversion report has three parts - converted, skipped with
            // reasons, and warnings (the rule was kept, but behaves a little
            // differently from the other tool's). A plain import only ever had the middle one.
            const sectioned = !!report.conversion;
            const warningItems = warnings.map((item) => `
                <li><span class="ir-name">${escapeHtml(item.name || '(unnamed rule)')}</span><span class="ir-warn">${escapeHtml(item.message)}</span></li>`).join('');
            const convertedItems = converted.map((name) => `<li>${escapeHtml(name || '(unnamed rule)')}</li>`).join('');
            el.innerHTML = `
                <h3 class="import-report-title" id="${titleId}">${escapeHtml(report.summary)}</h3>
                ${sectioned && convertedItems ? `<details class="import-report-converted"><summary>Converted (${converted.length})</summary><ul class="import-report-names">${convertedItems}</ul></details>` : ''}
                ${items ? `${sectioned ? `<h4 class="import-report-heading">Skipped (${skipped.length})</h4>` : ''}<ul class="import-report-list">${items}</ul>` : ''}
                ${warningItems ? `<h4 class="import-report-heading">Warnings (${warnings.length})</h4><ul class="import-report-list">${warningItems}</ul>` : ''}
                <div class="sub-actions"><button type="button" class="mini-btn" id="${dismissId}">Dismiss</button></div>`;
            const dismiss = document.getElementById(dismissId);
            if (dismiss) {
                dismiss.addEventListener('click', () => {
                    this.importReport = null;
                    this.renderImportReport();
                    const trigger = this.el('trigger');
                    if (trigger) trigger.focus();
                });
            }
        }

        // ---- importing -------------------------------------------------------

        /**
         * Parse the input and hand it to the background's bulk `setRules`,
         * which validates each rule, skips the bad ones and allocates DNR ids —
         * so this deliberately does not re-implement that validation.
         *
         * PER-5 / PER-62: "Keep existing rules" appends the import AFTER the rules
         * already there (it used to put it first, so a teammate's broad mock
         * silently out-ranked the user's own), skips exact duplicates instead of
         * doubling every rule on a re-import, and reports every rule it did not
         * import with its reason. Replace mode needs a second, confirming click.
         */
        async confirmImport() {
            const read = this.readImportJson();
            if (read.empty) {
                this.showError(this.message('empty', 'Paste some JSON first'));
                return;
            }
            if (read.error) {
                this.showError('That is not valid JSON');
                return;
            }
            const parsed = read.parsed;
            // B3-IMPORTERS: markup is only ever for a converter; with none that
            // recognises it, say so in terms of what was given, not "invalid JSON".
            if (read.xml) {
                const offered = this.refreshImportOffer({ announce: false });
                if (offered) {
                    this.focusConvert(offered);
                    return;
                }
                this.showError(read.candidates.length < 2
                    ? 'That XML could not be read — is it complete?'
                    : 'That XML is not an export SpliceTap can convert (it reads Charles rewrite, map-remote and block-list exports).');
                return;
            }
            const incoming = Array.isArray(parsed) ? parsed : parsed && parsed.rules;
            // B3-GROUPS: a version 2 export carries its groups beside the rules.
            const incomingGroups = (parsed && !Array.isArray(parsed) && Array.isArray(parsed.groups)) ? parsed.groups : [];

            // A Requestly export (rules with `ruleType` and `pairs`, plus group
            // objects) is well-formed — just not SpliceTap's schema. B2-F6: with
            // the converter loaded, the explanation is the "Convert N Requestly
            // rules" action; this click shows it (the input event already did,
            // if there was one) and hands focus to it.
            const offer = this.refreshImportOffer({ announce: false });
            if (offer) {
                this.focusConvert(offer);
                return;
            }
            if (parsed && !Array.isArray(parsed) && parsed.log && Array.isArray(parsed.log.entries)) {
                // A HAR, where the HAR converter is not loaded (the popup leaves it to the options page).
                this.showError(this.message('harElsewhere', 'This is a HAR file, but the HAR converter is not available here — nothing was imported.'));
                return;
            }
            if (!Array.isArray(incoming) || !incoming.length) {
                this.showError('No rules found in that JSON');
                return;
            }
            const isRequestlyItem = (item) => item && typeof item === 'object'
                && (Array.isArray(item.pairs) && typeof item.ruleType === 'string' || item.objectType === 'group');
            if (incoming.some(isRequestlyItem)) {
                // The converter did not load (src/importers/requestly.js), so all that can be done is say what the file is.
                this.showError('This looks like a Requestly export, but the converter is not available here — nothing was imported.');
                return;
            }

            await this.importRules(incoming, { groups: incomingGroups, scenarios: this.wantedScenarios(parsed) });
        }

        /** Point the user at the Convert action and say what it will do. */
        focusConvert(offer) {
            this.announce(this.offerAnnouncement(offer), 'info');
            const convert = this.el('convert');
            if (convert) convert.focus();
        }

        /**
         * B2-F6 / B3-IMPORTERS: the "Convert N <Tool> rules" action. Runs the
         * converter over the input as it is now, then imports the result through
         * the same append-and-dedupe path as any other import; the conversion
         * report (converted / skipped with reasons / warnings) lands in the
         * persistent import-report area. Groups the converter returns
         * (Requestly's, or the HAR importer's new group) are imported with the rules.
         */
        async convertImport() {
            const helpers = this.helpers;
            const was = this.importOffer;
            const offer = this.refreshImportOffer({ announce: false });
            if (!offer) {
                // The input changed under the button, or the converter is gone.
                this.showError(`That is no longer a${was && /^[AEIOU]/i.test(was.label) ? 'n' : ''} ${(was && was.label) || 'Requestly'} export`);
                return;
            }

            let result;
            try {
                result = helpers.normalizeConversion(offer.importer.convert(offer.candidate, this.converterOptions()));
            } catch (error) {
                // Handled: the user is told below, so this is a warning, not a crash.
                console.warn(`${offer.label} conversion failed:`, error);
                this.showError(`Could not convert the ${offer.label} rules: ${error && error.message ? error.message : 'unexpected error'}`);
                return;
            }

            const conversion = {
                tool: offer.label,
                total: result.total !== undefined ? result.total : Math.max(offer.count, result.rules.length + result.skipped.length),
                converted: result.converted !== undefined ? result.converted : result.rules.length,
                unit: result.unit,
                skipped: result.skipped.map((item) => ({ name: item.name, errors: [item.reason], notConverted: true })),
                warnings: result.warnings,
                names: result.rules.map((rule) => rule.name)
            };
            await this.importRules(result.rules, { conversion, groups: result.groups, newGroup: result.newGroup });
        }

        /**
         * The shared back half of every import: fresh ids on merge, exact
         * duplicates skipped, the background's own validation, and the report.
         * `conversion` is set when the rules came out of a converter.
         * B3-GROUPS: `groups` are the groups that came with the input (a version 2
         * export, or Requestly's). Merge mode appends the ones that are new by id
         * or name and sends the union; replace mode sends them as the whole set.
         * P6-6: `newGroup` (the HAR importer) means every rule belongs to the one
         * group in `groups`, which is always created new: merge mode then adds
         * the rules and the group with `addRules`, which never writes back a
         * stored rule.
         * P6-9: `scenarios` (from a SpliceTap export, when the user kept the
         * offer ticked) are added once the rules are stored, through
         * importScenarios, with each rule and group id in the file mapped to
         * the id it was stored under (or, for an exact duplicate, the id of
         * the rule already here).
         */
        async importRules(incoming, { conversion = null, groups = [], newGroup = false, scenarios = [] } = {}) {
            const merge = this.el('merge');
            const keepExisting = merge ? merge.checked : true;
            const snap = this.snapshot();

            // Re-fetch before merging: the host's rules are a snapshot that may
            // predate rules added from the overlay or another surface while it
            // was open, and "keep existing" promises not to lose those. Replace
            // mode needs the live count too, for its confirmation.
            let existing = [];
            let existingGroups = snap.groups;
            try {
                const fresh = await this.sendMessage({ type: 'getRules' });
                existing = (fresh && fresh.success && Array.isArray(fresh.rules)) ? fresh.rules : snap.rules;
                if (fresh && fresh.success && Array.isArray(fresh.groups)) existingGroups = fresh.groups;
            } catch (error) {
                existing = snap.rules;
            }

            // B2-F6: a conversion that produced nothing replaces nothing, so it
            // has no loss to confirm.
            const nothingToWrite = !!conversion && incoming.length === 0;
            if (!keepExisting && existing.length > 0 && !nothingToWrite && this.replaceArmed !== existing.length) {
                this.armReplace(existing.length);
                return;
            }
            const asNewGroup = keepExisting && !!newGroup && Array.isArray(groups) && groups.length === 1;

            // What the converter itself left out comes first in the report.
            const skipped = conversion ? conversion.skipped.slice() : [];
            // A rule bound for a group made just now is compared without its
            // group: it cannot be in that group yet.
            const fingerprint = (rule) => {
                if (!asNewGroup || !('groupId' in rule)) return ruleSignature(rule);
                const { groupId: _group, ...rest } = rule;
                return ruleSignature(rest);
            };
            const known = new Map(); // fingerprint -> { name, id } of the rule that holds it
            if (keepExisting) {
                for (const rule of existing) {
                    if (rule && typeof rule === 'object') known.set(fingerprint(rule), { name: rule.name, id: rule.id });
                }
            }
            // P6-9: id in the file -> id stored, for the scenarios.
            const ruleIds = {};

            // B3-GROUPS: which groups the import leaves behind, and where an
            // incoming group is one the user already has (by id or name) its rules
            // join that group instead of making a twin.
            const plan = asNewGroup
                ? { groups: existingGroups, remap: {}, added: 1, separated: [], skipped: [] }
                : this.helpers.planGroupImport(existingGroups, groups, { merge: keepExisting });
            for (const item of plan.skipped) skipped.push(item);
            // BUG-4: a group whose on/off state differs from the same-named one
            // here is imported as its own group; say so in the report.
            const groupNotes = (plan.separated || []).map((s) => ({
                name: s.name,
                message: `The imported group "${s.name}" is switched ${s.enabled ? 'on' : 'off'} but your existing group of that name is switched ${s.enabled ? 'off' : 'on'}, so its rules were put in a separate group, "${s.into}", which keeps the imported state (they were not added to your existing group).`
            }));

            // Fresh ids on merge so imported rules can never collide with, and
            // therefore overwrite, a rule already stored under the same id.
            const prepared = [];
            for (const original of incoming) {
                if (!original || typeof original !== 'object' || Array.isArray(original)) {
                    skipped.push({ name: '', errors: ['Not a rule object'] });
                    continue;
                }
                const rule = asNewGroup ? original : this.helpers.carryRuleGroup(original, plan.remap, plan.groups);
                const signature = fingerprint(rule);
                if (known.has(signature)) {
                    const twin = known.get(signature);
                    skipped.push({ name: rule.name, errors: [`Exact duplicate of "${twin.name}"`], duplicate: true });
                    if (typeof original.id === 'string' && typeof twin.id === 'string') ruleIds[original.id] = twin.id;
                    continue;
                }

                const next = {
                    ...stripRuntimeFields(rule),
                    id: keepExisting || !rule.id ? generateId() : rule.id
                };
                known.set(signature, { name: rule.name, id: next.id });
                if (typeof original.id === 'string') ruleIds[original.id] = next.id;
                // Same collision as duplicating a rule (PROD-1): exports carry
                // dnrRuleId, and setRules only allocates one when it is missing.
                // Re-importing alongside the originals would hand Chrome two DNR
                // rules with the same id, which rejects the entire batch and takes
                // every headers/queryparams rule down with it. The id is an
                // internal allocation, never user data, so always re-issue it.
                // (stripRuntimeFields drops it, and the counters of whoever
                // exported the file.)
                prepared.push(next);
            }

            // P6-9: id in the file -> id stored, for the groups (merge mode may
            // have joined an incoming group to one of the user's).
            const groupIds = {};
            for (const group of Array.isArray(groups) ? groups : []) {
                if (group && typeof group.id === 'string') {
                    groupIds[group.id] = Object.prototype.hasOwnProperty.call(plan.remap || {}, group.id) ? plan.remap[group.id] : group.id;
                }
            }

            if (!prepared.length) {
                // Everything was a duplicate or malformed: no rule to write,
                // but a scenario can still switch the duplicates' twins.
                const extra = await this.importScenarios(scenarios, ruleIds, groupIds);
                if (extra.state) this.imported({ rules: existing, groups: existingGroups, ...extra.state });
                this.finishImport({ added: 0, skipped, replaced: 0, dnrWarning: undefined, conversion, scenarios: extra });
                return;
            }

            try {
                if (asNewGroup) {
                    await this.addAsNewGroup(prepared, groups[0], { skipped, conversion });
                    return;
                }
                const message = {
                    type: 'setRules',
                    rules: keepExisting ? [...existing, ...prepared] : prepared
                };
                // B3-GROUPS: replace mode replaces the groups too (an import with
                // none clears them); merge mode sends the union, and only when the
                // input brought groups, so a background without groups never sees the key.
                if (!keepExisting) message.groups = plan.groups;
                else if (groups.length) message.groups = plan.groups;
                const response = await this.sendMessage(message);
                if (!response || !response.success) {
                    this.showError(`Import failed${response && response.error ? `: ${response.error}` : ''}`);
                    return;
                }
                const rules = response.rules || [];
                const nextGroups = Array.isArray(response.groups) ? response.groups : (message.groups || null);
                const extra = await this.importScenarios(scenarios, ruleIds, groupIds);
                this.imported({
                    rules,
                    groups: nextGroups,
                    ...(response.activeScenario !== undefined ? { activeScenario: response.activeScenario } : {}),
                    ...(extra.state || {})
                });

                // PER-27: the background names each rule it refused and why.
                const rejected = normalizeRejected(response.rejected);
                const landed = new Set(rules.map((r) => r.id));
                const added = Array.isArray(response.rules)
                    ? prepared.filter((r) => landed.has(r.id)).length
                    : prepared.length - rejected.length;
                this.finishImport({
                    added,
                    skipped: skipped.concat(rejected),
                    replaced: keepExisting ? 0 : existing.length,
                    dnrWarning: response.dnrWarning,
                    conversion,
                    groupsAdded: plan.added,
                    groupNotes,
                    scenarios: extra
                });
            } catch (error) {
                console.error('Import failed:', error);
                this.showError('Import failed');
            }
        }

        /**
         * P6-9: add the export's scenarios once its rules are stored. Resolves
         * { added, notes, state }: how many were added, a report line for each
         * one skipped (or for a failure), and the scenarios and active id to
         * hand the host. Never throws: the rules are already in.
         */
        async importScenarios(scenarios, ruleIds, groupIds) {
            if (!Array.isArray(scenarios) || !scenarios.length) return { added: 0, notes: [] };
            const label = (name) => `Scenario "${name || '(unnamed)'}"`;
            try {
                const response = await this.sendMessage({ type: 'importScenarios', scenarios, ruleIds, groupIds });
                if (!response || !response.success) {
                    const why = (response && response.error) || 'the scenarios could not be saved';
                    return { added: 0, notes: [{ name: 'Scenarios', message: `Not imported: ${why}` }] };
                }
                const notes = (Array.isArray(response.skipped) ? response.skipped : [])
                    .map((item) => ({ name: label(item && item.name), message: `Not imported: ${((item && item.errors) || []).join('; ') || 'not valid'}` }));
                return {
                    added: Array.isArray(response.added) ? response.added.length : 0,
                    notes,
                    state: Array.isArray(response.scenarios)
                        ? { scenarios: response.scenarios, activeScenario: response.activeScenario === undefined ? null : response.activeScenario }
                        : undefined
                };
            } catch (error) {
                console.error('Scenario import failed:', error);
                return { added: 0, notes: [{ name: 'Scenarios', message: 'Not imported: the scenarios could not be saved' }] };
            }
        }

        /**
         * P6-6: append `rules` and their new group in one write (addRules), so
         * nothing stored is written back. The group's id and every rule's id
         * are minted by the background.
         */
        async addAsNewGroup(rules, group, { skipped, conversion }) {
            const response = await this.sendMessage({
                type: 'addRules',
                rules: rules.map((rule) => {
                    const { id: _id, groupId: _group, ...rest } = rule;
                    return rest;
                }),
                group: { name: group.name, enabled: group.enabled === true }
            });
            const rejected = normalizeRejected(response && response.rejected);
            if (!response || !response.success) {
                if (rejected.length) {
                    // Every rule was refused: report them, as setRules' refusals are.
                    this.finishImport({ added: 0, skipped: skipped.concat(rejected), replaced: 0, dnrWarning: undefined, conversion });
                    return;
                }
                this.showError(`Import failed${response && response.error ? `: ${response.error}` : ''}`);
                return;
            }
            // addRules answers with the rules it added; the host's views need the whole list.
            try {
                const fresh = await this.sendMessage({ type: 'getRules' });
                if (fresh && fresh.success) this.imported({ rules: fresh.rules || [], groups: Array.isArray(fresh.groups) ? fresh.groups : null });
            } catch (error) {
                // The views refresh on their next load.
            }
            this.finishImport({
                added: Number(response.added) || 0,
                skipped: skipped.concat(rejected),
                replaced: 0,
                dnrWarning: response.dnrWarning,
                conversion,
                groupsAdded: response.groupId ? 1 : 0
            });
        }

        imported(state) {
            if (this.host.onImported) this.host.onImported(state);
        }

        /** Summarise an import: say it, record the details, refresh the views. */
        finishImport({ added, skipped, replaced, dnrWarning, conversion = null, groupsAdded = 0, groupNotes = [], scenarios = null }) {
            const duplicates = skipped.filter((item) => item.duplicate).length;
            const notConverted = skipped.filter((item) => item.notConverted).length;
            const invalid = skipped.length - duplicates - notConverted;
            const summary = this.helpers.importSummary({
                added, replaced, duplicates, notConverted, invalid, groupsAdded,
                scenariosAdded: scenarios ? scenarios.added : 0,
                ...(conversion ? { total: conversion.total, converted: conversion.converted, tool: conversion.tool, unit: conversion.unit } : {})
            });
            // P6-9: a scenario that was not imported is a note, beside the
            // rules' report rather than counted among the rules skipped.
            groupNotes = groupNotes.concat((scenarios && scenarios.notes) || []);

            // B2-F6: a conversion always leaves a report (what became what, and any
            // warnings), even when nothing was skipped; a plain import only when it skipped something.
            this.importReport = (skipped.length || conversion || groupNotes.length)
                ? {
                    summary,
                    skipped,
                    ...(conversion ? { conversion: true, converted: conversion.names } : {}),
                    ...((conversion || groupNotes.length) ? { warnings: ((conversion && conversion.warnings) || []).concat(groupNotes) } : {})
                }
                : null;
            this.renderImportReport();

            // CQ-3: an imported headers/queryparams rule can be stored yet
            // rejected by declarativeNetRequest, which previously left the user
            // with an unqualified success message for a rule that never applies.
            if (dnrWarning) {
                this.showError(`${summary} — but the network-layer rules could not be applied: ${dnrWarning}`);
            } else if (skipped.length) {
                // Error styling whenever anything was left out (PER-62).
                this.showError(summary);
            } else {
                this.showNotification(summary);
            }

            this.clearSource();
            this.refreshImportOffer({ announce: false }); // the input is empty now: no offer
            if (this.host.afterImport) this.host.afterImport({ summary, added });
            this.updateImportMode();
        }
    }

    const api = {
        create: (host) => new ImportFlow(host),
        ImportFlow,
        stripRuntimeFields,
        ruleSignature,
        sourceScenarios,
        normalizeRejected,
        DEFAULT_IDS
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    global.SpliceTapImportFlow = api;
})(typeof window !== 'undefined' ? window : globalThis);
