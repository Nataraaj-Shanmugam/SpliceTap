// Real-site suite: the extension against live public sites and APIs (see
// tests/real/harness.js). Needs network access to those hosts, and its
// results depend on third parties, so it is not part of `npm test`,
// `npm run test:e2e` or CI. Run it with `npm run test:real`.
module.exports = {
    testEnvironment: 'node',
    testMatch: ['**/tests/real/**/*.real.test.js'],
    testPathIgnorePatterns: ['/node_modules/', '/\\.claude/'],
    modulePathIgnorePatterns: ['/\\.claude/'],
    testTimeout: 120000,
    maxWorkers: 1
};
