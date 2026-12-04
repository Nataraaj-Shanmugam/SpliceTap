# Changelog

All notable changes to SpliceTap are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-12-03

First versioned release for upload to the Chrome Web Store.

### Added
- Seven rule types (mock, block, delay, redirect, rewrite and more) with
  URL, method, header and GraphQL operation matching.
- Rule groups, rule history, importers and a DevTools panel.
- Reproducible release build: `dist/splicetap-v<version>-<shortsha>.zip` with a
  `.sha256` file, deflated entries and fixed timestamps.
- Continuous integration that runs validate, lint, unit tests, packaging and the
  install-from-ZIP test on Chrome 120 and current stable.

### Changed
- `./build.sh` and `npm run build` run the end-to-end install test before
  they report success.
- Requires Node.js 20.19 or later for development.
