/**
 * SpliceTap options page: the fallback host for the rule editor.
 *
 * Entry points, all handed over by the popup or the background:
 *   ?action=new         open the editor for a new rule
 *   ?editRule=<id>      open the editor on an existing rule
 *   spliceTapPrefill    a { url, ts } handover in storage from the context
 *                       menu, used when the in-page editor could not open
 *
 * R1 / CQ-1: this file used to be a complete second rule editor — about 1,500
 * lines, including a 377-line save function and settings, statistics and
 * auto-save code for UI that had already moved to the popup. It drifted from
 * the in-page editor in ways the headless suite caught (dropped fields on
 * edit, dropped match conditions on block rules, different validation). The
 * editor is now src/rule-editor.js, shared with content/overlay.js; this page
 * only decides what to open and reports how it went.
 */

// Matches the background's handover: a prefill older than this is stale.
const PREFILL_MAX_AGE_MS = 30000;

// UX-1: apply the last resolved theme synchronously, before any await, so a
// light-theme user does not get a dark flash on every open. This script is the
// last element in <body>, so document.body exists already.
(function applyCachedThemeEarly() {
    try {
        const cached = window.localStorage.getItem('tm-theme');
        if ((cached === 'dark' || cached === 'light') && document.body) {
            document.body.classList.remove('theme-dark', 'theme-light');
            document.body.classList.add(`theme-${cached}`);
        }
    } catch (error) {
        // localStorage unavailable — applyTheme() still runs once settings load.
    }
})();

const statusEl = document.getElementById('status');

function setStatus(message, kind = 'info') {
    statusEl.textContent = message;
    statusEl.dataset.kind = kind;
}

function applyTheme(settings) {
    const theme = (settings && settings.theme) || 'auto';
    const resolved = theme === 'auto'
        ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
        : theme;
    document.body.classList.remove('theme-dark', 'theme-light');
    document.body.classList.add(`theme-${resolved}`);
    try {
        window.localStorage.setItem('tm-theme', resolved);
    } catch (error) {
        // cosmetic only
    }
}

const editor = window.SpliceTapRuleEditor.create({
    // This is an extension page: no page script to defend the form against,
    // so the shadow root can be open (which also lets accessibility tooling
    // audit the editor here).
    shadowMode: 'open',
    // PER-63: drafts of an unsaved rule are kept under this key (an extension
    // page has no tab of its own to the background's way of thinking).
    draftKey: 'options',
    onClose({ saved, rule }) {
        if (saved) {
            setStatus(`Saved "${rule && rule.name}"${rule && rule.enabled === false ? ' (switched off: it does nothing until you enable it)' : ''}. You can close this tab, or create another rule.`, 'success');
        } else {
            setStatus('Closed without saving.');
        }
        document.getElementById('newRuleBtn').focus();
    }
});

/** A context-menu prefill, if one was handed over recently. Consumed once. */
async function takePrefill() {
    try {
        const { spliceTapPrefill: prefill } = await chrome.storage.local.get('spliceTapPrefill');
        if (!prefill) return null;
        await chrome.storage.local.remove('spliceTapPrefill');
        if (typeof prefill.ts !== 'number' || !prefill.url) return null;
        if (Date.now() - prefill.ts > PREFILL_MAX_AGE_MS) return null;
        return prefill.url;
    } catch (error) {
        return null;
    }
}

// ---- P6-6: import from a file ---------------------------------------------
//
// A file chosen with the input or dropped on the drop zone is read as text and
// handed to the import flow the popup uses for a paste (src/import-flow.js):
// the same converters, the same "what this holds" step before anything is
// written, the same replace confirmation and the same report. The popup's
// Data tab links here (#import), because a file dialog closes a popup.

// Far beyond any rule export; a HAR saved with content can be large, but a
// file this size would stall the page while it is parsed.
const IMPORT_FILE_MAX = 100 * 1024 * 1024;

const importState = { name: '', text: '', size: 0 };
let importRules = [];
let importGroups = [];

const importEl = (id) => document.getElementById(id);

/** Read out a message through the hidden live region; errors assertively. */
function importAnnounce(message, type = 'info') {
    const region = importEl('importLive');
    if (!region) return;
    const assertive = type === 'error';
    region.setAttribute('role', assertive ? 'alert' : 'status');
    region.setAttribute('aria-live', assertive ? 'assertive' : 'polite');
    // An identical message is not a change, so it would not be read again.
    region.textContent = '';
    setTimeout(() => { region.textContent = message; }, 30);
}

function importSay(message, kind) {
    const el = importEl('importMessage');
    if (el) {
        el.textContent = message;
        el.dataset.kind = kind;
    }
    importAnnounce(message, kind === 'error' ? 'error' : 'info');
}

function formatFileSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const importFlow = window.SpliceTapImportFlow.create({
    helpers: window.SpliceTapPopupHelpers,
    sendMessage: (message) => chrome.runtime.sendMessage(message),
    announce: importAnnounce,
    showError: (message) => importSay(message, 'error'),
    showNotification: (message) => importSay(message, 'success'),
    snapshot: () => ({ rules: importRules, groups: importGroups }),
    readSource: () => importState.text,
    clearSource: () => clearImportFile({ quiet: true }),
    converterOptions: () => ({
        includeAll: !!(importEl('importIncludeAll') && importEl('importIncludeAll').checked),
        fileName: importState.name
    }),
    messages: { empty: 'Choose a file to import first' },
    ids: { trigger: 'importFile' },
    onImported: ({ rules, groups }) => {
        importRules = Array.isArray(rules) ? rules : importRules;
        if (Array.isArray(groups)) importGroups = groups;
    },
    // P6-10: an import changes how much is stored.
    afterImport: () => { refreshStorageUsage(); }
});

/** Forget the chosen file (after an import, or on Clear). */
function clearImportFile({ quiet = false } = {}) {
    importState.name = '';
    importState.text = '';
    importState.size = 0;
    const input = importEl('importFile');
    if (input) input.value = '';
    const info = importEl('importFileInfo');
    if (info) {
        info.hidden = true;
        info.textContent = '';
    }
    if (!quiet) {
        importFlow.refreshImportOffer({ announce: false });
        importFlow.updateImportMode();
        const message = importEl('importMessage');
        if (message) message.textContent = '';
    }
}

/** Load a File: say what it holds and what importing it would do. Nothing is written. */
async function loadImportFile(file) {
    if (!file) return;
    if (file.size > IMPORT_FILE_MAX) {
        clearImportFile();
        importSay(`"${file.name}" is ${formatFileSize(file.size)}; files over ${formatFileSize(IMPORT_FILE_MAX)} cannot be imported.`, 'error');
        return;
    }
    let text;
    try {
        text = await file.text();
    } catch (error) {
        clearImportFile();
        importSay(`"${file.name}" could not be read.`, 'error');
        return;
    }
    importState.name = file.name;
    importState.text = text;
    importState.size = file.size;
    const message = importEl('importMessage');
    if (message) message.textContent = '';
    // The rule list as it is now, for the replace confirmation's count.
    try {
        const state = await chrome.runtime.sendMessage({ type: 'getRules' });
        if (state && state.success) {
            importRules = Array.isArray(state.rules) ? state.rules : [];
            importGroups = Array.isArray(state.groups) ? state.groups : [];
        }
    } catch (error) {
        // The import itself fetches them again before writing.
    }
    showImportPreview({ announce: true });
}

/** "rules.json (4.2 KB): a SpliceTap export with 12 rules." and the offer to convert, if any. */
function showImportPreview({ announce = false } = {}) {
    const info = importEl('importFileInfo');
    if (!importState.name) return;
    const what = importFlow.describeSource();
    importFlow.updateImportMode();
    const line = `${importState.name} (${formatFileSize(importState.size)})${what ? ': ' + what : ''}`;
    if (info) {
        info.hidden = false;
        // When a converter takes the file, #importOffer says what it does.
        info.textContent = importFlow.importOffer ? `${importState.name} (${formatFileSize(importState.size)})` : line;
    }
    if (announce) {
        const action = importFlow.importOffer
            ? (importFlow.importOffer.actionLabel || window.SpliceTapPopupHelpers.convertLabel(importFlow.importOffer.count, importFlow.importOffer.label))
            : 'Import';
        importAnnounce(`${line} Use "${action}" to import.`);
    }
}

function setupImport() {
    const input = importEl('importFile');
    const zone = importEl('importDropZone');
    if (!input || !zone) return;

    input.addEventListener('change', () => loadImportFile(input.files && input.files[0]));

    // The drop zone is a button too: Enter or Space (or a click) opens the
    // same file dialog, so it is not a mouse-only control.
    zone.addEventListener('click', () => input.click());
    zone.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            input.click();
        }
    });
    const hasFiles = (event) => !!(event.dataTransfer && Array.from(event.dataTransfer.types || []).includes('Files'));
    zone.addEventListener('dragenter', (event) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        zone.classList.add('is-over');
    });
    zone.addEventListener('dragover', (event) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        zone.classList.add('is-over');
    });
    zone.addEventListener('dragleave', (event) => {
        if (!zone.contains(event.relatedTarget)) zone.classList.remove('is-over');
    });
    zone.addEventListener('drop', (event) => {
        event.preventDefault();
        zone.classList.remove('is-over');
        const files = event.dataTransfer && event.dataTransfer.files;
        if (!files || !files.length) return;
        if (files.length > 1) importSay(`${files.length} files were dropped; only "${files[0].name}" is read. Import the others one at a time.`, 'info');
        loadImportFile(files[0]);
    });
    // A file dropped beside the zone would otherwise replace this page with it.
    for (const type of ['dragover', 'drop']) {
        window.addEventListener(type, (event) => {
            if (!zone.contains(event.target) && event.dataTransfer && Array.from(event.dataTransfer.types || []).includes('Files')) {
                event.preventDefault();
                if (type === 'dragover') event.dataTransfer.dropEffect = 'none';
            }
        });
    }

    importEl('importConfirmBtn').addEventListener('click', () => importFlow.confirmImport());
    importEl('importConvertBtn').addEventListener('click', () => importFlow.convertImport());
    importEl('importMerge').addEventListener('change', () => importFlow.updateImportMode());
    // The HAR option changes what the file makes, so the preview is redone.
    importEl('importIncludeAll').addEventListener('change', () => {
        importFlow.disarmReplace();
        showImportPreview({ announce: !!importFlow.importOffer });
    });
    importEl('importClearBtn').addEventListener('click', () => {
        clearImportFile();
        input.focus();
    });
    importFlow.updateImportMode();
}

setupImport();

/**
 * P6-10: the usage meter — "Storage: 1.2 MB used" and what it is made of
 * (rules, rule history, other keys), measured by the background. Refreshed
 * after an import.
 */
async function refreshStorageUsage() {
    const total = document.getElementById('storageUsage');
    const list = document.getElementById('storageBreakdown');
    if (!total || !list) return;
    const helpers = window.SpliceTapPopupHelpers;
    try {
        const usage = await chrome.runtime.sendMessage({ type: 'getStorageUsage' });
        if (!usage || !usage.success) throw new Error((usage && usage.error) || 'no answer');
        total.textContent = helpers.usageText(usage);
        list.replaceChildren(...helpers.usageParts(usage).map(([label, size]) => {
            const item = document.createElement('li');
            item.textContent = `${label}: ${size}`;
            return item;
        }));
    } catch (error) {
        total.textContent = 'Storage: could not be measured';
        list.replaceChildren();
    }
}

async function init() {
    const manifest = chrome.runtime.getManifest();
    document.getElementById('version').textContent = `v${manifest.version}`;

    document.getElementById('newRuleBtn').addEventListener('click', () => {
        setStatus('');
        editor.open({});
    });
    document.getElementById('closeTabBtn').addEventListener('click', () => window.close());

    let state = null;
    try {
        state = await chrome.runtime.sendMessage({ type: 'getRules' });
        applyTheme(state && state.settings);
        if (state && state.success) {
            importRules = Array.isArray(state.rules) ? state.rules : [];
            importGroups = Array.isArray(state.groups) ? state.groups : [];
            importFlow.updateImportMode();
        }
    } catch (error) {
        setStatus('SpliceTap could not be reached. Reload this tab to try again.', 'error');
        return;
    }
    refreshStorageUsage();

    const params = new URLSearchParams(window.location.search);
    const editRuleId = params.get('editRule');
    const prefillUrl = await takePrefill();

    if (prefillUrl) {
        editor.open({ prefillUrl });
    } else if (editRuleId) {
        const rule = state && Array.isArray(state.rules) && state.rules.find((r) => r.id === editRuleId);
        if (rule) {
            editor.open({ rule, enableOnSave: params.get('fromCapture') === '1' });
        } else {
            setStatus('That rule no longer exists — it may have been deleted. You can create a new one instead.', 'error');
        }
    } else if (params.get('action') === 'new') {
        editor.open({});
    } else if (window.location.hash === '#import') {
        // The popup's "Import from a file" lands here: start at the file input.
        importEl('importFile').focus();
    }
}

init();
