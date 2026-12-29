/**
 * The packager (REL-4, REL-16): the ZIP is reproducible, its entries are
 * deflated, and the file name ties a build to its version and commit.
 * These run the real script as a child process, as `npm run package` does.
 */
const fs = require('fs');
const path = require('path');
const nodeCrypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const SCRIPT = path.join(ROOT, 'scripts', 'package-extension.js');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));

function build(env = {}) {
    const stdout = execFileSync(process.execPath, [SCRIPT], {
        cwd: ROOT, env: { ...process.env, ...env }, stdio: 'pipe'
    }).toString();
    const zips = fs.readdirSync(DIST).filter((f) => f.endsWith('.zip'));
    expect(zips).toHaveLength(1);
    const bytes = fs.readFileSync(path.join(DIST, zips[0]));
    return { name: zips[0], bytes, sha: nodeCrypto.createHash('sha256').update(bytes).digest('hex'), stdout };
}

/** Read the central directory: [{ name, method, time, date, size, packed }] */
function entriesOf(buf) {
    let eocd = buf.length - 22;
    while (buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
    const count = buf.readUInt16LE(eocd + 10);
    let off = buf.readUInt32LE(eocd + 16);
    const out = [];
    for (let i = 0; i < count; i++) {
        const nameLen = buf.readUInt16LE(off + 28);
        out.push({
            method: buf.readUInt16LE(off + 10), time: buf.readUInt16LE(off + 12), date: buf.readUInt16LE(off + 14),
            packed: buf.readUInt32LE(off + 20), size: buf.readUInt32LE(off + 24),
            name: buf.toString('utf8', off + 46, off + 46 + nameLen)
        });
        off += 46 + nameLen + buf.readUInt16LE(off + 30) + buf.readUInt16LE(off + 32);
    }
    return out;
}

describe('scripts/package-extension.js', () => {
    afterAll(() => { fs.rmSync(DIST, { recursive: true, force: true }); });

    test('two builds have the same sha256, even in different timezones', () => {
        const a = build({ TZ: 'UTC' });
        const b = build({ TZ: 'Pacific/Auckland' });
        expect(b.sha).toBe(a.sha);
        expect(a.stdout).toContain(`sha256 ${a.sha}`);
    });

    test('the timestamp follows SOURCE_DATE_EPOCH, read as UTC', () => {
        const { bytes } = build({ SOURCE_DATE_EPOCH: '1796280546', TZ: 'Asia/Kolkata' }); // 2026-12-03 06:49:06 UTC
        const [first] = entriesOf(bytes);
        expect(first.date).toBe(((2026 - 1980) << 9) | (12 << 5) | 3);
        expect(first.time).toBe((6 << 11) | (49 << 5) | 3);
    });

    test('entries are deflated, not stored', () => {
        const entries = entriesOf(build().bytes);
        const text = entries.filter((e) => /\.(js|html|css|json)$/.test(e.name));
        expect(text.length).toBeGreaterThan(5);
        for (const e of text) {
            expect(e.method).toBe(8);
            expect(e.packed).toBeLessThan(e.size);
        }
    });

    test('the name carries the version, and a stale zip is cleared', () => {
        fs.mkdirSync(DIST, { recursive: true });
        fs.writeFileSync(path.join(DIST, 'splicetap-v0.0.1.zip'), 'stale');
        const { name } = build();
        expect(name).toMatch(new RegExp(`^splicetap-v${manifest.version.replace(/\./g, '\\.')}(-[0-9a-f]{4,40})?\\.zip$`));
        expect(fs.readdirSync(DIST).filter((f) => f.endsWith('.zip'))).toEqual([name]);
    });

    test('the .sha256 file matches the zip', () => {
        const { name, sha } = build();
        expect(fs.readFileSync(path.join(DIST, `${name}.sha256`), 'utf8')).toBe(`${sha}  ${name}\n`);
    });

    test.each(['options/options.html', 'options/check.html', 'options/report.html', 'panel/panel.html', 'popup/popup.html', 'devtools/panel.html'])('%s ships with everything it loads', (file) => {
        const names = entriesOf(build().bytes).map((e) => e.name);
        const html = fs.readFileSync(path.join(ROOT, file), 'utf8');
        const refs = [...html.matchAll(/<(?:script[^>]*\ssrc|link[^>]*\shref)=["']([^"':]+)["']/g)]
            .map((m) => path.posix.normalize(path.posix.join(path.posix.dirname(file), m[1])));
        expect(refs.length).toBeGreaterThan(0);
        for (const one of [file, ...refs]) expect(names).toContain(one);
    });

    test('so does what is loaded by name, and nothing of the retired overlay is left', () => {
        const names = entriesOf(build().bytes).map((e) => e.name);
        for (const file of ['content/main-world.bundle.js', 'content/relay.bundle.js', 'content/live-on.js', 'content/check-probe.js', 'src/code-bridge.js', 'src/body-store.js', 'service_worker/code-responses.js', 'options/import-worker.js', 'vendor/yaml/dist/index.js']) expect(names).toContain(file);
        const worker = fs.readFileSync(path.join(ROOT, 'options', 'import-worker.js'), 'utf8');
        for (const m of worker.matchAll(/'\.\.\/(src\/[^']+\.js)'/g)) expect(names).toContain(m[1]);
        expect(names.filter((n) => /overlay|embed|^tools\/|^tests\//.test(n))).toEqual([]);
    });
});
