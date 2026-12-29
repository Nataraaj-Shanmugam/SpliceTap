/**
 * SpliceTap: reads what comes in away from the page, so a 50 MB file does not
 * freeze it (feature 32). Holds the file between the two steps.
 */
/* global importScripts, self */
importScripts(
    '../src/common.js', '../src/matcher.js', '../src/templates.js', '../src/rule-schema.js', '../src/faults.js', '../src/placeholders.js', '../src/format.js', '../src/from-calls.js', '../src/rule-review.js',
    '../src/importers/requestly.js', '../src/importers/modheader.js', '../src/importers/resource-override.js', '../src/importers/charles.js', '../src/importers/curl.js', '../src/importers/har.js', '../src/importers/openapi.js', '../src/importers/postman.js',
    '../src/transfer.js'
);

let found = null;
self.onmessage = async ({ data }) => {
    const answer = (value) => self.postMessage(Object.assign({ ask: data.ask }, value));
    try {
        if (data.do === 'recognise') {
            let yaml = null;
            // The YAML reader is only fetched for a file that may be YAML.
            if (!/^\s*(?:[[{<]|\$?\s*curl\b)/i.test(data.text)) yaml = await import('../vendor/yaml/dist/index.js');
            found = globalThis.SpliceTapTransfer.recognise(data.text, { parseYaml: yaml ? (text) => yaml.parse(text, { maxAliasCount: 100 }) : undefined });
            answer({ found: Object.assign({}, found, { source: undefined }) });
        } else if (data.do === 'prepare') answer({ made: globalThis.SpliceTapTransfer.prepare(found, data.options) });
    } catch (error) {
        answer({ error: String((error && error.message) || error) });
    }
};
