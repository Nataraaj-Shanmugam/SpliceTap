// The test helper (tools/runner) in a real browser. Needs playwright-core and
// SPLICETAP_CHROME; see tests/runner/helper.pw.test.js.
module.exports = {
    testEnvironment: 'node',
    testMatch: ['**/tests/runner/*.pw.test.js'],
    modulePathIgnorePatterns: ['/\\.claude/']
};
