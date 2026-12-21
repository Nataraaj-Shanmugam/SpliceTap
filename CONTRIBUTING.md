# Contributing to SpliceTap

Thank you for your interest in contributing to SpliceTap! This document provides guidelines and information for contributors.

## 🚀 Getting Started

### Prerequisites
- Node.js 20.19 or later (`.nvmrc` pins 22; run `nvm use`)
- Chrome or Chromium for the browser tests (see "End-to-end tests" below)
- Basic knowledge of JavaScript, HTML, and CSS
- Familiarity with Chrome Extension APIs

### Development Setup
1. Fork the repository on GitHub
2. Clone your fork: `git clone https://github.com/YOUR_USERNAME/SpliceTap.git`
   (or the upstream repository: `https://github.com/Nataraaj-Shanmugam/SpliceTap.git`)
3. Navigate to the project: `cd SpliceTap`
4. Install the exact dependencies from the lockfile: `npm ci`
5. Check the setup: `npm test`
6. Load the extension in Chrome:
   - Open `chrome://extensions/`
   - Enable "Developer mode"
   - Click "Load unpacked" and select the project directory

## 📋 Development Guidelines

### Code Style
- Use ES6+ features when possible
- Follow consistent naming conventions (camelCase for variables, PascalCase for classes)
- Use meaningful variable and function names
- Add JSDoc comments for public functions
- Keep functions small and focused (single responsibility)

### File Structure
- **src/**: Shared utilities and common code
- **service_worker/**: Background scripts and service worker
- **popup/**: Extension popup UI and logic
- **content/**: Content scripts for page injection
- **options/**: Settings and options page
- **assets/**: Icons, images, and static files
- **tests/**: Test files and test utilities

### Manifest V3 Compliance
- Use service workers instead of background pages
- Use declarativeNetRequest for request interception
- Avoid inline scripts and styles (CSP compliance)
- Use chrome.storage APIs for data persistence

## 🧪 Testing

### Running Tests
```bash
# Unit tests (jsdom/node, no browser needed)
npm test

# One unit test file
npx jest tests/matcher.test.js

# Lint
npm run lint

# Validate manifest.json
npm run validate

# End-to-end tests (launch Chrome with the extension loaded)
npm run test:e2e

# One end-to-end file
npx jest --config jest.e2e.config.js tests/e2e/install.e2e.test.js
```

### End-to-end tests
The browser tests load the extension into a real Chrome. They need
Chrome for Testing, because branded Chrome 137 and later ignores
`--load-extension`. `npm ci` downloads the Chrome that Puppeteer pins and the
tests use it by default. To test against a specific version instead, install it
and point `PUPPETEER_EXECUTABLE_PATH` at it:

```bash
# prints "chrome@<version> <path to the binary>"; install is a no-op if already present
CHROME="$(npx puppeteer browsers install chrome@120.0.6099.109 | awk '{print $2}')"
PUPPETEER_EXECUTABLE_PATH="$CHROME" npm run test:e2e
```

CI runs the same steps on Chrome 120.0.6099.109 (the minimum supported
version) and on current stable.

### Building the package
```bash
npm run build      # validate, lint, unit tests, e2e, then package
./build.sh         # same gates, plus the install-from-ZIP test
./build.sh --fast  # package only, skipping the gates
```
The ZIP is written to `dist/splicetap-v<version>-<shortsha>.zip` with a
`.sha256` file beside it. It is reproducible: the same commit gives the same
bytes (set `SOURCE_DATE_EPOCH` to override the timestamp).

### Test Requirements
- All new features must include tests
- Tests should cover both success and error cases
- Performance-critical code should include performance tests
- UI changes should include accessibility tests

### Test Categories
1. **Unit Tests** (`tests/*.test.js`): individual functions, utilities and UI logic
2. **End-to-end Tests** (`tests/e2e/*.e2e.test.js`): the real extension in Chrome, including the packaged ZIP

## 🔧 Making Changes

### Before You Start
1. Check existing issues to avoid duplicate work
2. Open an issue to discuss major features before building them
3. Ensure your development environment is set up correctly

### Development Process
1. Create a feature branch: `git checkout -b feature/your-feature-name`
2. Make your changes following the code style guidelines
3. Add or update tests as needed
4. Test your changes thoroughly
5. Update documentation if necessary
6. Commit with clear, descriptive messages

### Commit Message Format
```
type(scope): brief description

Longer description if needed

Fixes #issue-number
```

Types: `feat`, `fix`, `docs`, `style`, `refactor`, `test`, `chore`

### Pull Request Process
1. Ensure all tests pass
2. Update README.md if needed
3. Add your changes to the Unreleased section of CHANGELOG.md
4. Create a pull request with:
   - Clear title and description
   - Reference to related issues
   - Screenshots for UI changes
   - Testing instructions

## 🐛 Bug Reports

### Before Reporting
- Search existing issues for duplicates
- Test with the latest version
- Try to reproduce the issue consistently

### Bug Report Template
```markdown
**Bug Description**
A clear description of what the bug is.

**Steps to Reproduce**
1. Go to '...'
2. Click on '....'
3. See error

**Expected Behavior**
What you expected to happen.

**Screenshots**
If applicable, add screenshots.

**Environment**
- Browser: [Chrome/Firefox/Edge]
- Version: [Browser version]
- Extension Version: [Extension version]
- OS: [Windows/Mac/Linux]

**Additional Context**
Any other context about the problem.
```

## 🚀 Feature Requests

### Before Requesting
- Check if the feature already exists
- Search existing feature requests
- Consider if the feature fits the project scope

### Feature Request Template
```markdown
**Feature Description**
A clear description of what you want to happen.

**Use Case**
Describe the problem this feature would solve.

**Proposed Solution**
Describe the solution you'd like.

**Alternatives Considered**
Other solutions you've considered.

**Additional Context**
Any other context, mockups, or examples.
```

## 📚 Documentation

### Documentation Guidelines
- Keep documentation up to date with code changes
- Use clear, concise language
- Include code examples where helpful
- Add screenshots for UI features

### Areas to Document
- New features and their usage
- API changes and breaking changes
- Configuration options
- Troubleshooting guides

## 🔐 Security

### Security Guidelines
- Never commit API keys or sensitive data
- Follow principle of least privilege for permissions
- Validate all user inputs
- Use CSP-compliant code only
- Report security issues privately

### Reporting Security Issues
Please **don't** open a public issue for a vulnerability — it's visible to
everyone before there's a fix.

Preferred: [open a private security advisory](https://github.com/Nataraaj-Shanmugam/SpliceTap/security/advisories/new).
It stays between you and the maintainer until a patch ships, and GitHub
handles disclosure once it does.

If you'd rather not use GitHub, email nataraajshanmugam08@gmail.com.

Either way, please include:
- Description of the vulnerability
- Steps to reproduce
- Potential impact
- Suggested fixes (if any)

## 📄 License

By contributing to SpliceTap, you agree that your contributions will be licensed under the MIT License.

## 🤝 Code of Conduct

### Our Standards
- Be respectful and inclusive
- Focus on constructive feedback
- Help others learn and grow
- Maintain a positive environment

### Unacceptable Behavior
- Harassment or discrimination
- Trolling or inflammatory comments
- Personal attacks
- Publishing private information

### Enforcement
Report violations privately to nataraajshanmugam08@gmail.com. All reports
will be reviewed and investigated.

## 🙋 Getting Help

### Resources
- [Chrome Extension Documentation](https://developer.chrome.com/docs/extensions/)
- [Manifest V3 Migration Guide](https://developer.chrome.com/docs/extensions/mv3/intro/)
- [WebExtensions API](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API)

### Community
- [GitHub Issues](https://github.com/Nataraaj-Shanmugam/SpliceTap/issues) — bugs, questions and feature requests

Public threads are preferable to email for anything non-sensitive: the
answer stays searchable for the next person who hits the same thing.

## 🎉 Recognition

Contributors are recognized in:
- The repository's [contributors list](https://github.com/Nataraaj-Shanmugam/SpliceTap/graphs/contributors)
- Release notes for significant contributions

Thank you for contributing to SpliceTap!