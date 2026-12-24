/**
 * Keeps tests/e2e/JOURNEYS.md honest: every test it names exists, no journey
 * is listed twice, and the totals at the top are the rows counted.
 */

const fs = require('fs');
const path = require('path');

const E2E = path.join(__dirname, 'e2e');
const text = fs.readFileSync(path.join(E2E, 'JOURNEYS.md'), 'utf8');

const rows = text.split('\n')
    .filter((line) => /^\| [A-Z]{3}-\d{2} \|/.test(line))
    .map((line) => {
        const [id, journey, before, now, tests] = line.slice(2, -1).split(' | ').map((cell) => cell.trim());
        const cited = (tests || '').split('<br>').filter(Boolean).map((cite) => {
            const m = /^([\w-]+): `(.+)`$/.exec(cite);
            return m ? { file: m[1], title: m[2] } : { bad: cite };
        });
        return { id, journey, before, now, cited };
    });

/** The names of the tests a file defines, as written (escaped quotes undone). */
const names = new Map();
function testNames(file) {
    if (!names.has(file)) {
        const source = fs.readFileSync(path.join(E2E, `${file}.e2e.test.js`), 'utf8');
        const found = [];
        const definition = /(?:\btest(?:\.\w+)*|\bafter\w*Merge|\))\s*\(\s*(['"`])((?:\\.|(?!\1).)*)\1/g;
        for (const m of source.matchAll(definition)) found.push(m[2].replace(/\\(.)/g, '$1'));
        names.set(file, found);
    }
    return names.get(file);
}

const total = (label) => {
    const m = new RegExp(`^\\| ${label} \\| (\\d+) \\| ?([\\d.]+%)?`, 'm').exec(text);
    return m && { count: Number(m[1]), share: m[2] };
};
const share = (n) => `${((100 * n) / rows.length).toFixed(1)}%`;

test('every journey has its own ID and says whether it was and is covered', () => {
    expect(rows.length).toBeGreaterThan(200);
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
    expect(rows.filter((r) => !/^(yes|no)$/.test(r.before) || !/^(yes|yes, bug \d+|no)$/.test(r.now)).map((r) => r.id)).toEqual([]);
});

test('a journey is marked covered exactly when it names a test, and that test exists', () => {
    const wrong = [];
    for (const row of rows) {
        if (row.now.startsWith('yes') !== (row.cited.length > 0)) wrong.push(`${row.id}: "${row.now}" with ${row.cited.length} tests`);
        for (const cite of row.cited) {
            if (cite.bad) wrong.push(`${row.id}: cannot read ${cite.bad}`);
            else if (!testNames(cite.file).some((name) => name.includes(cite.title))) wrong.push(`${row.id}: no test "${cite.title}" in ${cite.file}`);
        }
    }
    expect(wrong).toEqual([]);
});

test('the totals are the rows counted', () => {
    const before = rows.filter((r) => r.before === 'yes').length;
    const now = rows.filter((r) => r.now.startsWith('yes')).length;
    expect(total('In the list').count).toBe(rows.length);
    expect(total('Covered before')).toEqual({ count: before, share: share(before) });
    expect(total('Covered now')).toEqual({ count: now, share: share(now) });
});
