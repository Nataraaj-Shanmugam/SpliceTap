/**
 * SWS-1 / REL-13: the content-script bundles the manifest loads are exact
 * concatenations of their sources, and the manifest loads only them.
 */
const fs = require('fs');
const path = require('path');
const { BUNDLES, build } = require('../scripts/build-bundles');

const ROOT = path.join(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));

describe('content-script bundles', () => {
    test.each(BUNDLES.map((b) => [b.out, b]))('%s is up to date (npm run bundle)', (out, bundle) => {
        expect(fs.readFileSync(path.join(ROOT, out), 'utf8')).toBe(build(bundle));
    });

    test('each world loads exactly its bundle, and no script file is listed twice', () => {
        const entries = manifest.content_scripts;
        const main = entries.find((e) => e.world === 'MAIN');
        const relay = entries.find((e) => !e.world && e.run_at === 'document_start');
        expect(main.js).toEqual(['content/main-world.bundle.js']);
        expect(relay.js).toEqual(['content/relay.bundle.js']);
        const all = entries.flatMap((e) => e.js);
        expect(new Set(all).size).toBe(all.length);
    });
});
