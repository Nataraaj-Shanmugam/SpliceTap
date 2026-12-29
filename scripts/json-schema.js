/**
 * Checks a value against a JSON Schema: the part of draft 2020-12 that
 * docs/format/splicetap-3.schema.json uses. Kept small on purpose, so
 * checking a file needs nothing installed. Returns [{ path, message }].
 */
'use strict';

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);

function check(value, schema, root = schema, path = []) {
    if (schema === true) return [];
    if (schema === false) return [{ path, message: 'is not allowed here' }];
    if (schema.$ref) return check(value, schema.$ref.split('/').slice(1).reduce((at, key) => at[key], root), root, path);
    const out = [];
    const fail = (message) => out.push({ path, message });
    if (schema.type) {
        const actual = typeOf(value);
        const allowed = [].concat(schema.type);
        if (!allowed.includes(actual) && !(actual === 'integer' && allowed.includes('number'))) {
            fail(`must be ${allowed.join(' or ')}, not ${actual}`);
            return out;
        }
    }
    if (schema.const !== undefined && value !== schema.const) fail(`must be ${JSON.stringify(schema.const)}`);
    if (schema.enum && !schema.enum.includes(value)) fail(`must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(', ')}`);
    if (typeof value === 'string') {
        if (schema.minLength !== undefined && value.length < schema.minLength) fail(schema.minLength === 1 ? 'must not be empty' : `must have at least ${schema.minLength} characters`);
        if (schema.maxLength !== undefined && value.length > schema.maxLength) fail(`must have at most ${schema.maxLength} characters`);
        if (schema.pattern && !new RegExp(schema.pattern).test(value)) fail(`does not look right (${schema.pattern})`);
    }
    if (typeof value === 'number') {
        if (schema.minimum !== undefined && value < schema.minimum) fail(`must be at least ${schema.minimum}`);
        if (schema.maximum !== undefined && value > schema.maximum) fail(`must be at most ${schema.maximum}`);
    }
    if (Array.isArray(value)) {
        if (schema.minItems !== undefined && value.length < schema.minItems) fail(`must have at least ${schema.minItems} entries`);
        if (schema.maxItems !== undefined && value.length > schema.maxItems) fail(`must have at most ${schema.maxItems} entries`);
        if (schema.items) value.forEach((item, i) => out.push(...check(item, schema.items, root, path.concat(i))));
    }
    if (typeOf(value) === 'object') {
        for (const key of schema.required || []) if (value[key] === undefined) fail(`needs "${key}"`);
        for (const [key, item] of Object.entries(value)) {
            const own = schema.properties && schema.properties[key];
            if (own !== undefined) out.push(...check(item, own, root, path.concat(key)));
            else if (schema.additionalProperties !== undefined) {
                if (schema.additionalProperties === false) out.push({ path: path.concat(key), message: 'is not a field of this format' });
                else out.push(...check(item, schema.additionalProperties, root, path.concat(key)));
            }
        }
    }
    for (const part of schema.allOf || []) out.push(...check(value, part, root, path));
    if (schema.if) {
        const then = check(value, schema.if, root, path).length === 0 ? schema.then : schema.else;
        if (then) out.push(...check(value, then, root, path));
    }
    if (schema.anyOf && !schema.anyOf.some((part) => check(value, part, root, path).length === 0)) {
        fail(schema.description ? `must be: ${schema.description}` : 'fits none of the forms allowed here');
    }
    return out;
}

module.exports = { check };
