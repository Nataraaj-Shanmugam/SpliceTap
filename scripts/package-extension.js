/**
 * Package the extension into a Chrome-Web-Store-ready ZIP.
 *
 * Why this exists (audit finding C-12): the previous "package" script shelled
 * out to the system `zip` binary, which is not installed on the stated dev
 * platform (win32 + Git Bash) — `npm run build` failed at this step even when
 * tests passed. It also used a denylist of `-x` excludes that missed several
 * internal-only files (`.claude/`, `CONTRIBUTING.md`, `scripts/`,
 * `index.js`), so a
 * successful run would still have shipped them.
 *
 * This script has no dependency on any external tool or npm package — it
 * writes a valid, reproducible ZIP (deflated entries, fixed timestamps) using only Node's `fs`,
 * `path`, and `zlib` (for CRC32 by way of `zlib.crc32`, added in Node 20+;
 * falls back to a pure-JS CRC32 table on older Node).
 *
 * Instead of a denylist, it builds an ALLOWLIST by walking manifest.json's
 * own references: icons, the background service worker (and its static
 * `import` graph), every content script, and every HTML page manifest.json
 * points at (popup, options, devtools panel) plus each page's own
 * <script src> / <link href> assets. Anything manifest.json does not
 * actually need — docs/, CONTRIBUTING.md, tests/, scripts/,
 * node_modules/, package*.json, README.md, .claude/, .git — is excluded by construction, not by an
 * ever-growing denylist that has to be kept in sync by hand.
 */

'use strict';

const { findChromiumTextProblem, isTextFile } = require('./chromium-text');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const nodeCrypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const OUTPUT_DIR = path.join(ROOT, 'dist');

// ---------------------------------------------------------------------------
// CRC32 (PNG/ZIP share the same algorithm — PNG spec Annex D "Sample CRC code")
// ---------------------------------------------------------------------------
const crc32 = (() => {
    if (zlib.crc32) {
        // Node 20.12+ exposes zlib.crc32(data[, seed]) natively.
        return (buf) => zlib.crc32(buf) >>> 0;
    }
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        }
        table[n] = c >>> 0;
    }
    return (buf) => {
        let c = 0xFFFFFFFF;
        for (let i = 0; i < buf.length; i++) {
            c = table[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
        }
        return (c ^ 0xFFFFFFFF) >>> 0;
    };
})();

// Reproducibility (REL-16): the DOS timestamp never comes from the wall clock
// or the local timezone. It is SOURCE_DATE_EPOCH if set, else the HEAD commit
// time, else a fixed constant (1980-01-01 UTC, the DOS epoch), and it is read
// back with the UTC getters so the same inputs give the same bytes anywhere.
const DOS_EPOCH_SECONDS = 315532800;

function gitOutput(args) {
    try {
        return execFileSync('git', args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    } catch (e) {
        return '';
    }
}

function resolveEpochSeconds(env = process.env) {
    const fromEnv = env.SOURCE_DATE_EPOCH;
    if (fromEnv && /^\d+$/.test(fromEnv)) return Math.max(Number(fromEnv), DOS_EPOCH_SECONDS);
    const fromGit = gitOutput(['log', '-1', '--format=%ct']);
    if (/^\d+$/.test(fromGit)) return Math.max(Number(fromGit), DOS_EPOCH_SECONDS);
    return DOS_EPOCH_SECONDS;
}

function shortSha() {
    const sha = gitOutput(['rev-parse', '--short', 'HEAD']);
    return /^[0-9a-f]{4,40}$/.test(sha) ? sha : '';
}

function zipFileName(version, sha) {
    return sha ? `splicetap-v${version}-${sha}.zip` : `splicetap-v${version}.zip`;
}

function toDosTime(date) {
    return ((date.getUTCHours() & 0x1F) << 11) | ((date.getUTCMinutes() & 0x3F) << 5) | ((date.getUTCSeconds() / 2) & 0x1F);
}
function toDosDate(date) {
    return (((date.getUTCFullYear() - 1980) & 0x7F) << 9) | (((date.getUTCMonth() + 1) & 0xF) << 5) | (date.getUTCDate() & 0x1F);
}

/**
 * Build a ZIP archive from a list of { name, data }. Entries are deflated
 * (stored only when deflate would not make them smaller) and stamped with
 * `epochSeconds`, so the same entries always give the same bytes.
 */
function buildZip(entries, epochSeconds = DOS_EPOCH_SECONDS) {
    const stamp = new Date(epochSeconds * 1000);
    const dosTime = toDosTime(stamp);
    const dosDate = toDosDate(stamp);

    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const { name, data } of entries) {
        const nameBuf = Buffer.from(name.replace(/\\/g, '/'), 'utf8');
        const crc = crc32(data);
        const size = data.length;
        const deflated = zlib.deflateRawSync(data, { level: 9 });
        const useDeflate = deflated.length < size;
        const payload = useDeflate ? deflated : data;
        const method = useDeflate ? 8 : 0;

        const localHeader = Buffer.alloc(30);
        localHeader.writeUInt32LE(0x04034b50, 0);
        localHeader.writeUInt16LE(20, 4);   // version needed
        localHeader.writeUInt16LE(0, 6);    // flags
        localHeader.writeUInt16LE(method, 8); // compression: 8 deflate, 0 stored
        localHeader.writeUInt16LE(dosTime, 10);
        localHeader.writeUInt16LE(dosDate, 12);
        localHeader.writeUInt32LE(crc, 14);
        localHeader.writeUInt32LE(payload.length, 18); // compressed size
        localHeader.writeUInt32LE(size, 22); // uncompressed size
        localHeader.writeUInt16LE(nameBuf.length, 26);
        localHeader.writeUInt16LE(0, 28);   // extra field length

        localParts.push(localHeader, nameBuf, payload);

        const centralHeader = Buffer.alloc(46);
        centralHeader.writeUInt32LE(0x02014b50, 0);
        centralHeader.writeUInt16LE(20, 4);  // version made by
        centralHeader.writeUInt16LE(20, 6);  // version needed
        centralHeader.writeUInt16LE(0, 8);   // flags
        centralHeader.writeUInt16LE(method, 10); // compression
        centralHeader.writeUInt16LE(dosTime, 12);
        centralHeader.writeUInt16LE(dosDate, 14);
        centralHeader.writeUInt32LE(crc, 16);
        centralHeader.writeUInt32LE(payload.length, 20);
        centralHeader.writeUInt32LE(size, 24);
        centralHeader.writeUInt16LE(nameBuf.length, 28);
        centralHeader.writeUInt16LE(0, 30);  // extra field length
        centralHeader.writeUInt16LE(0, 32);  // comment length
        centralHeader.writeUInt16LE(0, 34);  // disk number start
        centralHeader.writeUInt16LE(0, 36);  // internal attrs
        centralHeader.writeUInt32LE(0, 38);  // external attrs
        centralHeader.writeUInt32LE(offset, 42); // offset of local header

        centralParts.push(centralHeader, nameBuf);

        offset += localHeader.length + nameBuf.length + payload.length;
    }

    const centralDirectory = Buffer.concat(centralParts);
    const centralDirectoryOffset = offset;

    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0, 4);   // disk number
    end.writeUInt16LE(0, 6);   // disk with central dir
    end.writeUInt16LE(entries.length, 8);  // entries on this disk
    end.writeUInt16LE(entries.length, 10); // total entries
    end.writeUInt32LE(centralDirectory.length, 12);
    end.writeUInt32LE(centralDirectoryOffset, 16);
    end.writeUInt16LE(0, 20); // comment length

    return Buffer.concat([...localParts, centralDirectory, end]);
}

// ---------------------------------------------------------------------------
// Allowlist discovery — walk manifest.json's own references.
// ---------------------------------------------------------------------------
function readText(relPath) {
    return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function addFile(set, relPath) {
    const normalized = relPath.replace(/^\.\//, '');
    if (set.has(normalized)) return false;
    const abs = path.join(ROOT, normalized);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        throw new Error(`Manifest-referenced file is missing on disk: ${normalized}`);
    }
    set.add(normalized);
    return true;
}

/**
 * Resolve a reference path against the directory of the file that referenced
 * it. A leading "/" is a package-root-relative path (how Chrome resolves
 * extension URLs like devtools.js's `chrome.devtools.panels.create('SpliceTap',
 * '/assets/icons/icon-16.png', '/devtools/panel.html', ...)`), so it must
 * resolve against ROOT, not get joined onto fromRelDir — otherwise
 * `path.join('devtools', '/devtools/panel.html')` silently produces the
 * nonexistent 'devtools/devtools/panel.html' and the real file is dropped.
 */
function resolveRel(fromRelDir, ref) {
    if (ref.startsWith('/')) {
        return ref.slice(1);
    }
    return path.join(fromRelDir, ref).split(path.sep).join('/');
}

/** Follow static `import ... from '...'` / `import '...'` in a JS file, one level, recursively. */
function collectJsImports(set, relPath, seen) {
    if (seen.has(relPath)) return;
    seen.add(relPath);
    const src = readText(relPath);
    const dir = path.posix.dirname(relPath.split(path.sep).join('/'));
    const importRe = /import\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
    let m;
    while ((m = importRe.exec(src))) {
        const ref = m[1];
        if (!ref.endsWith('.js')) continue; // only local JS modules
        const resolved = resolveRel(dir, ref);
        if (addFile(set, resolved)) {
            collectJsImports(set, resolved, seen);
        }
    }
}

/** Pull <script src="..."> and <link href="..."> (same-dir/relative, non-http) refs out of an HTML file. */
function collectHtmlAssets(set, relPath) {
    const src = readText(relPath);
    const dir = path.posix.dirname(relPath.split(path.sep).join('/'));
    const refRe = /<(?:script[^>]*\ssrc|link[^>]*\shref)=["']([^"':]+)["']/g;
    let m;
    while ((m = refRe.exec(src))) {
        const ref = m[1];
        if (/^https?:/i.test(ref)) continue;
        const resolved = resolveRel(dir, ref);
        addFile(set, resolved);
    }
    // devtools.js creates the panel with a literal "panel.html" reference —
    // not a <script>/<link> tag, so scan quoted .html string literals too.
    const htmlRefRe = /["']([.\w/-]+\.html)["']/g;
    while ((m = htmlRefRe.exec(src))) {
        const ref = m[1];
        const resolved = resolveRel(dir, ref);
        const abs = path.join(ROOT, resolved);
        if (fs.existsSync(abs) && !set.has(resolved)) {
            addFile(set, resolved);
            collectHtmlAssets(set, resolved);
        }
    }
}

function buildAllowlist(manifest) {
    const files = new Set();

    files.add('manifest.json');

    const iconMaps = [manifest.icons, manifest.action && manifest.action.default_icon];
    for (const map of iconMaps) {
        if (!map) continue;
        for (const iconPath of Object.values(map)) addFile(files, iconPath);
    }

    if (manifest.background && manifest.background.service_worker) {
        const swPath = manifest.background.service_worker;
        addFile(files, swPath);
        collectJsImports(files, swPath, new Set());
        // SWS-4: files the worker hands to Chrome by path at run time (the
        // user-script bridge, registered with chrome.userScripts) are named
        // only as strings; ship each one that exists.
        for (const f of [...files]) {
            if (!f.startsWith('service_worker/') || !f.endsWith('.js')) continue;
            const literal = /['"]((?:src|content|options|popup|devtools)\/[\w./-]+\.js)['"]/g;
            let m;
            while ((m = literal.exec(readText(f))) !== null) {
                if (fs.existsSync(path.join(ROOT, m[1]))) addFile(files, m[1]);
            }
        }
    }

    for (const script of manifest.content_scripts || []) {
        for (const js of script.js || []) addFile(files, js);
    }

    if (manifest.action && manifest.action.default_popup) {
        addFile(files, manifest.action.default_popup);
        collectHtmlAssets(files, manifest.action.default_popup);
    }

    if (manifest.side_panel && manifest.side_panel.default_path) {
        addFile(files, manifest.side_panel.default_path);
        collectHtmlAssets(files, manifest.side_panel.default_path);
    }

    if (manifest.options_ui && manifest.options_ui.page) {
        addFile(files, manifest.options_ui.page);
        collectHtmlAssets(files, manifest.options_ui.page);
    }

    if (manifest.devtools_page) {
        addFile(files, manifest.devtools_page);
        collectHtmlAssets(files, manifest.devtools_page);
        // devtools.html's own <script src> (devtools.js) may itself reference
        // panel.html by string literal (chrome.devtools.panels.create), which
        // collectHtmlAssets already follows via the quoted-.html scan above —
        // but that scan only inspects HTML files, so also scan devtools.js.
        for (const f of [...files]) {
            if (f.endsWith('devtools.js')) {
                const dir = path.posix.dirname(f.split(path.sep).join('/'));
                const src = readText(f);
                const htmlRefRe = /["']([.\w/-]+\.html)["']/g;
                let m;
                while ((m = htmlRefRe.exec(src))) {
                    const resolved = resolveRel(dir, m[1]);
                    if (fs.existsSync(path.join(ROOT, resolved)) && !files.has(resolved)) {
                        addFile(files, resolved);
                        collectHtmlAssets(files, resolved);
                    }
                }
            }
        }
    }

    // Pages that our own pages and the worker open by name, and what a page
    // loads by name: getURL('options/check.html'), new Worker('x.js'),
    // importScripts('../src/y.js'), import('../vendor/z.js').
    const named = /['"`]((?:src|options|panel|popup|devtools)\/[\w./-]+\.(?:html|js))(?:[?#'"`$])|(?:Worker|import)\(\s*['"]([.\w/-]+\.js)['"]|['"](\.\.\/src\/[\w./-]+\.js)['"]/g;
    const read = new Set();
    for (let more = true; more;) {
        more = false;
        for (const f of [...files]) {
            if (read.has(f) || !/^(?:service_worker|options|panel|popup|devtools|ui)\/.*\.js$/.test(f)) continue;
            read.add(f);
            more = true;
            for (const m of readText(f).matchAll(named)) {
                const found = m[1] || resolveRel(path.posix.dirname(f), m[2] || m[3]);
                if (files.has(found) || !fs.existsSync(path.join(ROOT, found))) continue;
                addFile(files, found);
                if (found.endsWith('.html')) collectHtmlAssets(files, found);
                else collectJsImports(files, found, new Set());
            }
        }
    }

    for (const resource of manifest.web_accessible_resources || []) {
        for (const r of resource.resources || []) {
            if (r.includes('*')) continue;
            addFile(files, r);
            if (r.endsWith('.html')) collectHtmlAssets(files, r);
        }
    }

    return files;
}

function main() {
    const manifest = JSON.parse(readText('manifest.json'));
    const allowlist = buildAllowlist(manifest);

    const entries = [...allowlist].sort().map((relPath) => ({
        name: relPath,
        data: fs.readFileSync(path.join(ROOT, relPath)),
    }));

    // Refuse to build a package Chrome would refuse to install. A content
    // script containing a Unicode noncharacter is rejected as "not UTF-8
    // encoded" even though it decodes fine everywhere else — see
    // scripts/chromium-text.js for the incident that made this necessary.
    const problems = entries
        .filter((e) => isTextFile(e.name))
        .map((e) => ({ name: e.name, problem: findChromiumTextProblem(e.data) }))
        .filter((r) => r.problem);
    if (problems.length > 0) {
        console.error('Refusing to package — Chrome would reject these files:');
        for (const r of problems) console.error(`  ${r.name}: ${r.problem}`);
        process.exit(1);
    }

    console.log('Packaging extension — allowlisted files (derived from manifest.json):');
    for (const e of entries) console.log('  ' + e.name);
    console.log(`\n${entries.length} files, ${entries.reduce((n, e) => n + e.data.length, 0)} bytes uncompressed.`);

    // Name the artifact after the manifest version and the commit, so an
    // upload can never be confused with a previous build in the same folder,
    // and clear stale zips so dist/ only ever holds this build.
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    for (const f of fs.readdirSync(OUTPUT_DIR)) {
        if (/^splicetap-.*\.zip(\.sha256)?$/.test(f)) fs.rmSync(path.join(OUTPUT_DIR, f));
    }
    const outputZip = path.join(OUTPUT_DIR, zipFileName(manifest.version, shortSha()));

    const zipBuffer = buildZip(entries, resolveEpochSeconds());
    fs.writeFileSync(outputZip, zipBuffer);
    const digest = nodeCrypto.createHash('sha256').update(zipBuffer).digest('hex');
    fs.writeFileSync(`${outputZip}.sha256`, `${digest}  ${path.basename(outputZip)}\n`);
    console.log(`\nWrote ${outputZip} (${zipBuffer.length} bytes).`);
    console.log(`sha256 ${digest}`);
}

// Run only when invoked directly, so tests and the manifest validator can
// reuse buildAllowlist() to reason about exactly what ships.
if (require.main === module) {
    main();
}

module.exports = { buildAllowlist, buildZip, resolveEpochSeconds, zipFileName, ROOT };
