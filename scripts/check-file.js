/**
 * Checks SpliceTap files: the published schema, then each rule as the
 * extension itself would.
 *
 *   npm run check:file -- path/to/file.json [more files]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { check } = require('./json-schema');
const format = require('../src/format');
const { validateRule } = require('../src/rule-schema');

const SCHEMA = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'format', 'splicetap-3.schema.json'), 'utf8'));

/** Every mistake in a file's text, as readable lines. Older files are only read, not held to the schema. */
function checkText(text) {
    const got = format.read(text, { app: require('../package.json').version, validateRule });
    if (!got.ok) return [got.error];
    const out = got.mistakes.map((m) => `Line ${m.line}: ${m.message}`);
    if (got.version < 3) return out;
    for (const m of check(JSON.parse(text), SCHEMA)) out.push(`Line ${format.lineOf(text, m.path)}: ${m.path.join('.') || 'the file'} ${m.message}`);
    return out;
}

if (require.main === module) {
    const files = process.argv.slice(2);
    if (files.length === 0) {
        console.error('Which file? npm run check:file -- path/to/file.json');
        process.exit(2);
    }
    let wrong = 0;
    for (const file of files) {
        const mistakes = checkText(fs.readFileSync(file, 'utf8'));
        if (mistakes.length === 0) console.log(`${file}: fine`);
        else {
            wrong++;
            console.log(`${file}:\n${mistakes.map((m) => '  ' + m).join('\n')}`);
        }
    }
    process.exit(wrong ? 1 : 0);
}

module.exports = { checkText, SCHEMA };
