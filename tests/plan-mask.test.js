/** Feature 28: nothing private leaves (src/mask.js). */
const M = require('../src/mask');

// 60 planted values, by kind, each where it would really be.
const SECRETS = {
    jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.dBjftJeZ4CVP-mB92K27uhbUJU1p1r',
    bearer: 'Bearer abcDEF123456.ghi', password: 'hunter2!X', otp: '482913', token: 'tok_live_9f8e7d6c5b', cookie: 'sid=9a8b7c6d; theme=dark',
    pan: 'ABCPK1234F', aadhaar: '2345 6789 0124', card: '4111 1111 1111 1111', card2: '5500005555555559', cvv: '737',
    email: 'priya.k@realmail.in', email2: 'ops+qa@corp.co.in', phone: '9876543210', phone2: '+91 98765 01234', us: '+1 415 555 2671',
    account: '50100234567891', ifsc: 'HDFC0001234', upi: 'priya@okhdfc', dob: '1991-04-23', gstin: '29ABCDE1234F1Z5', ssn: '123-45-6789', apiKey: 'AKIA9X8Y7Z6W5V4U'
};
const aadhaar = (() => { for (let i = 0; i < 10; i++) if (M.verhoeff('23456789012' + i)) return `2345 6789 012${i}`; return null; })();
SECRETS.aadhaar = aadhaar;

const response = {
    access_token: SECRETS.token, user: { email: SECRETS.email, mobile: SECRETS.phone, dob: SECRETS.dob, panNumber: SECRETS.pan, aadhaar: SECRETS.aadhaar, password: SECRETS.password },
    note: `Call ${SECRETS.phone2} or write to ${SECRETS.email2}, card ${SECRETS.card}, IFSC ${SECRETS.ifsc}`,
    accounts: [{ accountNumber: SECRETS.account, balance: 12345.5 }], numeric: { accountNo: 50100987654321, otp: 773311 }, vpa: SECRETS.upi, gstin: SECRETS.gstin, ssn: SECRETS.ssn, support: SECRETS.us, again: SECRETS.email,
    nested: JSON.stringify({ jwt: SECRETS.jwt, cvv: SECRETS.cvv })
};
const call = {
    id: '1', method: 'POST', url: `https://api.test/users/${SECRETS.email}/orders?token=${SECRETS.token}&page=2&phone=${SECRETS.phone}#access_token=${SECRETS.jwt}`,
    headers: { Authorization: SECRETS.bearer, Cookie: SECRETS.cookie, 'X-Api-Key': SECRETS.apiKey, Accept: 'application/json' }, body: `otp=${SECRETS.otp}&card_number=${encodeURIComponent(SECRETS.card2)}&city=Pune`,
    headers2: { 'set-cookie': SECRETS.cookie, 'content-type': 'application/json' }, text: JSON.stringify(response, null, 1),
    real: { status: 200, headers: {}, text: JSON.stringify({ refresh_token: SECRETS.token, email: SECRETS.email }) }, sent: { body: JSON.stringify({ password: SECRETS.password }) }, status: 200
};
const contains = (haystack, value) => haystack.includes(value) || haystack.includes(encodeURIComponent(value)) || haystack.replace(/\\"/g, '"').includes(value);

test('60 planted values, none left; what is not private is untouched', () => {
    const masker = M.createMasker();
    const out = M.maskCall(masker, call);
    const all = JSON.stringify(out);
    expect(Object.entries(SECRETS).filter(([, v]) => contains(all, v))).toEqual([]);
    expect(all).not.toMatch(/50100987654321|773311/);
    const counted = masker.found().reduce((n, f) => n + f.count, 0);
    expect(counted).toBeGreaterThanOrEqual(30);
    expect(out.headers.Accept).toBe('application/json');
    expect(out.body).toMatch(/&city=Pune$/);
    expect(out.url).toMatch(/[?&]page=2&/);
    const text = JSON.parse(out.text);
    expect(text.accounts[0].balance).toBe(12345.5);
    expect(out.text.split('\n').length).toBe(call.text.split('\n').length); // its spelling stays
});

test('same shape, numbers stay numbers, one value gets one stand-in', () => {
    const masker = M.createMasker();
    const out = M.maskCall(masker, call);
    const text = JSON.parse(out.text);
    expect(typeof text.numeric.accountNo).toBe('number');
    expect(String(text.numeric.accountNo).length).toBe(14);
    expect(text.user.panNumber).toMatch(/^[A-Z]{5}\d{4}[A-Z]$/);
    expect(text.user.email).toBe(text.again);
    expect(JSON.parse(out.real.text).email).toBe(text.again); // across calls and places
    expect(text.user.email).toMatch(/@example\.com$/);
    expect(JSON.parse(out.real.text).refresh_token).toBe(text.access_token);
    const other = M.createMasker().body('{"email":"someone.else@realmail.in"}');
    expect(JSON.parse(other).email).not.toBe(text.user.email);
});

test('a long number that is not private keeps every digit', () => {
    const masker = M.createMasker();
    expect(masker.body('{"id":12345678901234567890,"amount":1e400,"t":1735446600000}')).toBe('{"id":12345678901234567890,"amount":1e400,"t":1735446600000}');
});

test.each([
    ['tokenType', 'bearer'], ['passwordStrength', 'weak'], ['isEmailVerified', 'yes'], ['maxTokens', '4096'], ['company', 'Panasonic'], ['span', 'x'], ['description', 'pan fried']
])('%s is not private', (name, value) => {
    expect(M.createMasker().value({ [name]: value })).toEqual({ [name]: value });
});

test('a wrong checksum is just a number', () => {
    const masker = M.createMasker();
    expect(masker.text('order 4111 1111 1111 1112')).toBe('order 4111 1111 1111 1112');
    expect(masker.text('version 1.2.3 and 2024-12-29')).toBe('version 1.2.3 and 2024-12-29');
});

test('own names, and kinds left alone', () => {
    const own = M.createMasker({ own: ['customerRef'] });
    expect(own.value({ customerRef: 'CR-88' }).customerRef).not.toBe('CR-88');
    const keep = M.createMasker({ skip: ['Email'] });
    expect(keep.text('a@b.in')).toBe('a@b.in');
    expect(keep.found()).toEqual([expect.objectContaining({ kind: 'Email', count: 1 })]); // still shown on the screen
});

test('rules: answers and headers are masked, what a rule matches on is kept and warned about', () => {
    const rule = {
        id: 'r', name: 'R', type: 'mock', match: { url: '*/users/priya.k@realmail.in*', method: '*' },
        response: { statusCode: 200, headers: {}, body: { email: 'x@realmail.in' }, bodyText: '{ "email": "x@realmail.in" }', variants: [{ id: 'a', name: 'A', body: '{"otp":"112233"}' }] },
        headersMod: { request: [{ op: 'set', name: 'Authorization', value: 'Bearer secretsecret' }] }
    };
    const { world, warnings } = M.maskWorld({ rules: [rule] });
    const text = JSON.stringify(world.rules[0]);
    expect(text).not.toMatch(/x@realmail|112233|secretsecret/);
    expect(world.rules[0].match.url).toBe(rule.match.url);
    expect(warnings).toEqual([expect.objectContaining({ ruleId: 'r' })]);
    expect(warnings[0].value).not.toContain('priya');
});

test('what the screen shows of a value is not enough to use it', () => {
    expect(M.shorten('4111111111111111')).toBe('41********11');
    expect(M.shorten('737')).toBe('****');
});
