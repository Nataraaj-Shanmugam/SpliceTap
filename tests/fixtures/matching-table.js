/**
 * Feature 6's table: match, method, address, does it match. One table for the
 * page's matcher, Try a URL and Chrome's own testMatchOutcome.
 */
const eq = (value) => ({ op: 'equals', value });
const API = 'https://api.shop.in/orders?page=2&tag=a&tag=b';

const MATCHING_TABLE = [
    ['path equals', { parts: { path: eq('/orders') } }, 'GET', API, true],
    ['path equals, longer path', { parts: { path: eq('/api/user') } }, 'GET', 'https://x.in/api/users/settings', false],
    ['path equals, one level down', { parts: { path: eq('/api/user') } }, 'GET', 'https://x.in/api/user/settings', false],
    ['path starts', { parts: { path: { op: 'starts', value: '/api' } } }, 'GET', 'https://x.in/api/user', true],
    ['path starts, no', { parts: { path: { op: 'starts', value: '/v2' } } }, 'GET', 'https://x.in/api/user', false],
    ['path contains', { parts: { path: { op: 'contains', value: 'user' } } }, 'GET', 'https://x.in/api/user', true],
    ['path contains does not look at the query', { parts: { path: { op: 'contains', value: 'page' } } }, 'GET', API, false],
    ['path wildcard', { parts: { path: { op: 'wildcard', value: '/orders/*/items' } } }, 'GET', 'https://x.in/orders/7/items', true],
    ['path wildcard is whole', { parts: { path: { op: 'wildcard', value: '/orders/*' } } }, 'GET', 'https://x.in/v1/orders/7', false],
    ['path regex', { parts: { path: { op: 'regex', value: '^/orders/\\d+$' } } }, 'GET', 'https://x.in/orders/71', true],
    ['path regex, no', { parts: { path: { op: 'regex', value: '^/orders/\\d+$' } } }, 'GET', 'https://x.in/orders/new', false],
    ['host equals', { parts: { host: eq('api.shop.in') } }, 'GET', API, true],
    ['host equals, sub-domain', { parts: { host: eq('shop.in') } }, 'GET', API, false],
    ['host in any letter case', { parts: { host: eq('API.Shop.IN') } }, 'GET', API, true],
    ['host contains', { parts: { host: { op: 'contains', value: 'shop' } } }, 'GET', API, true],
    ['host wildcard', { parts: { host: { op: 'wildcard', value: '*.shop.in' } } }, 'GET', API, true],
    ['host with its port', { parts: { host: eq('localhost:3000') } }, 'GET', 'http://localhost:3000/a', true],
    ['host with another port', { parts: { host: eq('localhost:3000') } }, 'GET', 'http://localhost:3001/a', false],
    ['host without a port takes any', { parts: { host: eq('localhost') } }, 'GET', 'http://localhost:3001/a', true],
    ['query equals', { parts: { query: [{ name: 'page', op: 'equals', value: '2' }] } }, 'GET', API, true],
    ['query equals, other value', { parts: { query: [{ name: 'page', op: 'equals', value: '3' }] } }, 'GET', API, false],
    ['query equals, a repeated name: any value', { parts: { query: [{ name: 'tag', op: 'equals', value: 'b' }] } }, 'GET', API, true],
    ['query present', { parts: { query: [{ name: 'tag', op: 'present' }] } }, 'GET', API, true],
    ['query present, no', { parts: { query: [{ name: 'q', op: 'present' }] } }, 'GET', API, false],
    ['query absent', { parts: { query: [{ name: 'q', op: 'absent' }] } }, 'GET', API, true],
    ['query absent, no', { parts: { query: [{ name: 'page', op: 'absent' }] } }, 'GET', API, false],
    ['query value is decoded', { parts: { query: [{ name: 'q', op: 'equals', value: 'a b' }] } }, 'GET', 'https://x.in/?q=a%20b', true],
    ['two query conditions, both', { parts: { query: [{ name: 'page', op: 'equals', value: '2' }, { name: 'tag', op: 'present' }] } }, 'GET', API, true],
    ['methods', { methods: ['GET', 'HEAD'] }, 'HEAD', API, true],
    ['methods, no', { methods: ['GET', 'HEAD'] }, 'POST', API, false],
    ['case: a pattern', { url: '*/Orders*', caseSensitive: true }, 'GET', API, false],
    ['case: a path', { parts: { path: eq('/Orders') }, caseSensitive: true }, 'GET', API, false],
    ['case off: a path', { parts: { path: eq('/Orders') } }, 'GET', API, true],
    ['case: a regex', { url: '/\\/Orders/', caseSensitive: true }, 'GET', API, false],
    ['but not a pattern', { url: '*/orders*', not: [{ url: '*page=2*' }] }, 'GET', API, false],
    ['but not a path', { url: '*/orders*', not: [{ parts: { path: eq('/orders/export') } }] }, 'GET', 'https://x.in/orders/export', false],
    ['but not, only for a method', { url: '*/orders*', not: [{ url: '*', methods: ['DELETE'] }] }, 'GET', API, true],
    ['but not, that method', { url: '*/orders*', not: [{ url: '*', methods: ['DELETE'] }] }, 'DELETE', API, false],
    ['parts and pattern together', { url: '*tag=a*', parts: { path: eq('/orders') } }, 'GET', API, true],
    ['the sentence of the plan', { methods: ['GET', 'HEAD'], parts: { host: eq('api.shop.in'), path: { op: 'starts', value: '/orders' }, query: [{ name: 'page', op: 'equals', value: '2' }] }, not: [{ parts: { path: eq('/orders/export') } }] }, 'GET', 'https://api.shop.in/orders/export?page=2', false]
];

module.exports = { MATCHING_TABLE };
